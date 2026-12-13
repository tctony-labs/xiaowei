package config

import (
	"reflect"
	"testing"
	"time"
)

func TestScalarArrayOverrides(t *testing.T) {
	for _, tc := range []struct {
		input string
		want  any
	}{
		{"  a , b  ", []string{"a", "b"}},
		{"-10, 11", []int32{-10, 11}},
		{"1,2", []uint16{1, 2}},
		{"true, false", []bool{true, false}},
		{"1.5,2.5", []float64{1.5, 2.5}},
		{"1m,2s", []time.Duration{time.Minute, 2 * time.Second}},
	} {
		v := reflect.New(reflect.TypeOf(tc.want)).Elem()
		if !setOverride(v, tc.input) || !reflect.DeepEqual(v.Interface(), tc.want) {
			t.Errorf("failed to parse %T", tc.want)
		}
		if !setOverride(v, "") || v.Len() != 0 {
			t.Errorf("failed to clear %T", tc.want)
		}
	}
	for _, input := range []any{[]string{}, []int{}, [][]int{}, []Server{}} {
		v := reflect.New(reflect.TypeOf(input)).Elem()
		if setOverride(v, "1,,2") {
			t.Errorf("accepted empty item for %T", input)
		}
	}
	for _, input := range []any{[][]int{}, []Server{}} {
		v := reflect.New(reflect.TypeOf(input)).Elem()
		if setOverride(v, "1,2") || setOverride(v, "") {
			t.Errorf("accepted non-scalar list %T", input)
		}
	}
}
