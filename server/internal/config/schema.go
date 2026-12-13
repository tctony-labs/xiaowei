package config

import (
	"encoding"
	"fmt"
	"log/slog"
	"os"
	"reflect"
	"strconv"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

// Both input formats address the same tagged fields, including omitted YAML fields.
func fieldIndex(t reflect.Type, name string) int {
	if t.Kind() != reflect.Struct || name == "" || name == "-" {
		return -1
	}
	for i := range t.NumField() {
		field := t.Field(i)
		tag, _, _ := strings.Cut(field.Tag.Get("yaml"), ",")
		if field.IsExported() && tag == name {
			return i
		}
	}
	return -1
}

func scalarTag(t reflect.Type) string {
	if t == reflect.TypeFor[time.Duration]() ||
		reflect.PointerTo(t).Implements(reflect.TypeFor[encoding.TextUnmarshaler]()) {
		return "!!str"
	}
	switch t.Kind() {
	case reflect.String:
		return "!!str"
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return "!!int"
	case reflect.Bool:
		return "!!bool"
	case reflect.Float32, reflect.Float64:
		return "!!float"
	}
	return ""
}

// Check every mapping, including those inside fields this version will ignore.
func validateKeys(node *yaml.Node) error {
	switch node.Kind {
	case yaml.MappingNode:
		seen := make(map[string]bool)
		for i := 0; i < len(node.Content); i += 2 {
			key := node.Content[i]
			if key.Kind != yaml.ScalarNode || key.Tag != "!!str" || key.Value == "" {
				return fmt.Errorf("config has an invalid key (line %d)", key.Line)
			}
			if seen[key.Value] {
				return fmt.Errorf("config has a duplicate key (line %d)", key.Line)
			}
			seen[key.Value] = true
			if err := validateKeys(node.Content[i+1]); err != nil {
				return err
			}
		}
	case yaml.SequenceNode:
		for _, child := range node.Content {
			if err := validateKeys(child); err != nil {
				return err
			}
		}
	case yaml.AliasNode:
		return fmt.Errorf("config aliases are unsupported (line %d)", node.Line)
	}
	return nil
}

func validateNode(node *yaml.Node, t reflect.Type, path string) error {
	if t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if tag := scalarTag(t); tag != "" {
		if node.Kind != yaml.ScalarNode || node.Tag != tag {
			return fmt.Errorf("config %s has an invalid scalar type (line %d)", path, node.Line)
		}
		return nil
	}
	if t.Kind() == reflect.Slice {
		if node.Kind != yaml.SequenceNode || node.Tag != "!!seq" {
			return fmt.Errorf("config %s must be a list (line %d)", path, node.Line)
		}
		for _, entry := range node.Content {
			if err := validateNode(entry, t.Elem(), path); err != nil {
				return err
			}
		}
		return nil
	}
	if node.Kind != yaml.MappingNode || node.Tag != "!!map" {
		return fmt.Errorf("config must contain a mapping (line %d)", node.Line)
	}
	for i := 0; i < len(node.Content); i += 2 {
		key := node.Content[i]
		child := strings.TrimPrefix(path+"."+key.Value, ".")
		index := fieldIndex(t, key.Value)
		if index < 0 {
			slog.Warn("ignoring unknown config field", "field", child, "line", key.Line)
			continue
		}
		if err := validateNode(node.Content[i+1], t.Field(index).Type, child); err != nil {
			return err
		}
	}
	return nil
}

func applyOverrides(cfg *Config, fileEnv map[string]string) error {
	overrides := make(map[string]string)
	for name, value := range fileEnv {
		if isOverride(name) {
			overrides[name] = value
		}
	}
	for _, pair := range os.Environ() {
		name, value, _ := strings.Cut(pair, "=")
		if isOverride(name) {
			overrides[name] = value
		}
	}

apply:
	for name, value := range overrides {
		path := strings.TrimPrefix(name, "XIAOWEI_")
		target := reflect.ValueOf(cfg).Elem()
		for _, part := range strings.Split(path, "__") {
			// An unknown override must not enable an optional section such as llm.
			t := target.Type()
			if t.Kind() == reflect.Pointer {
				t = t.Elem()
			}
			if t.Kind() != reflect.Struct || scalarTag(t) != "" || part == "" {
				return fmt.Errorf("invalid config override %s", name)
			}
			index := fieldIndex(t, strings.ToLower(part))
			if index < 0 || part != strings.ToUpper(part) {
				slog.Warn("ignoring unknown config override", "name", name)
				continue apply
			}
			if target.Kind() == reflect.Pointer {
				if target.IsNil() {
					target.Set(reflect.New(target.Type().Elem()))
				}
				target = target.Elem()
			}
			target = target.Field(index)
		}
		if !setOverride(target, value) {
			return fmt.Errorf("invalid config override %s", name)
		}
	}
	return nil
}

func isOverride(name string) bool {
	path, ok := strings.CutPrefix(name, "XIAOWEI_")
	return ok && strings.Contains(path, "__")
}

func setOverride(target reflect.Value, value string) bool {
	if target.Kind() == reflect.Pointer && scalarTag(target.Type().Elem()) != "" {
		target.Set(reflect.New(target.Type().Elem()))
		target = target.Elem()
	}
	if target.Kind() != reflect.Slice {
		return setScalar(target, value)
	}
	if scalarTag(target.Type().Elem()) == "" {
		return false
	}
	if strings.TrimSpace(value) == "" {
		target.SetZero()
		return true
	}
	parts := strings.Split(value, ",")
	list := reflect.MakeSlice(target.Type(), len(parts), len(parts))
	for i, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" || !setScalar(list.Index(i), part) {
			return false
		}
	}
	target.Set(list)
	return true
}

func setScalar(target reflect.Value, value string) bool {
	t := target.Type()
	if t == reflect.TypeFor[time.Duration]() {
		duration, err := time.ParseDuration(value)
		target.SetInt(int64(duration))
		return err == nil
	}
	if decoder, ok := target.Addr().Interface().(encoding.TextUnmarshaler); ok {
		return decoder.UnmarshalText([]byte(value)) == nil
	}
	switch target.Kind() {
	case reflect.String:
		target.SetString(value)
		return true
	case reflect.Bool:
		v, err := strconv.ParseBool(value)
		target.SetBool(v)
		return err == nil
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		v, err := strconv.ParseInt(value, 10, t.Bits())
		target.SetInt(v)
		return err == nil
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		v, err := strconv.ParseUint(value, 10, t.Bits())
		target.SetUint(v)
		return err == nil
	case reflect.Float32, reflect.Float64:
		v, err := strconv.ParseFloat(value, t.Bits())
		target.SetFloat(v)
		return err == nil
	}
	return false
}
