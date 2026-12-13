// Package gateway connects local handlers over a full-duplex Unix socket.
package gateway

import (
	"encoding/binary"
	"errors"
	"io"
	"strings"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/known/emptypb"
)

const (
	unary      = pb.MethodKind_METHOD_KIND_UNARY
	streaming  = pb.MethodKind_METHOD_KIND_SERVER_STREAMING
	maxFrame   = 9 << 20
	maxPayload = 8 << 20
	maxOptions = 64 << 10
)

type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string {
	return e.Code + ": " + e.Message
}

func invalid(message string) error {
	return &Error{"INCOMPATIBLE", message}
}

func readFrame(r io.Reader) (*pb.Frame, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(header[:])
	if n == 0 || n > maxFrame {
		return nil, invalid("invalid frame length")
	}
	data := make([]byte, n)
	if _, err := io.ReadFull(r, data); err != nil {
		return nil, err
	}
	frame := new(pb.Frame)
	if err := proto.Unmarshal(data, frame); err != nil || frame.Body == nil {
		return nil, invalid("invalid frame")
	}
	return frame, nil
}

func writeFrame(w io.Writer, frame *pb.Frame) error {
	data, err := proto.MarshalOptions{}.MarshalAppend(make([]byte, 4), frame)
	if err != nil {
		return err
	}
	if len(data) <= 4 || len(data) > maxFrame+4 {
		return invalid("invalid frame length")
	}
	binary.BigEndian.PutUint32(data, uint32(len(data)-4))
	n, err := w.Write(data)
	if err == nil && n != len(data) {
		return io.ErrShortWrite
	}
	return err
}

func validName(name string) bool {
	return name != "" && len(name) <= 200 && !strings.Contains(name, "..") &&
		!strings.HasPrefix(name, ".") && !strings.HasSuffix(name, ".")
}

func validRoute(route *pb.Route) bool {
	return route != nil && route.ControlVersion == 3 && route.ContractVersion == 1 &&
		validName(route.Name) && validName(route.Input) && validName(route.Output)
}

func validate(m *pb.Manifest) (map[string]*pb.RouteRegistration, error) {
	if m == nil || len(m.Events) != 0 {
		return nil, invalid("expected method manifest")
	}
	routes := make(map[string]*pb.RouteRegistration)
	for _, entry := range m.Routes {
		if entry == nil || !validRoute(entry.Route) || routes[entry.Route.Name] != nil ||
			!validKind(entry) ||
			entry.TimeoutMs == 0 || entry.MaxConcurrency == 0 ||
			(entry.OptionsSchema != nil && !validName(*entry.OptionsSchema)) {
			return nil, invalid("invalid or duplicate registration")
		}
		routes[entry.Route.Name] = entry
	}
	return routes, nil
}

func validKind(entry *pb.RouteRegistration) bool {
	switch entry.Kind {
	case unary:
		return entry.StreamPolicy == nil
	case streaming:
		return entry.OptionsSchema == nil && validPolicy(entry.StreamPolicy)
	default:
		return false
	}
}

func compatible(actual, expected *pb.Route) bool {
	return validRoute(expected) && actual.Name == expected.Name &&
		actual.Input == expected.Input && actual.Output == expected.Output
}

func checkCall(entry *pb.RouteRegistration, call *pb.Call, kind pb.MethodKind,
	allowReference bool,
) error {
	if entry == nil {
		return &Error{"UNKNOWN_ROUTE", "route not registered"}
	}
	if entry.Kind != kind {
		return &Error{"WRONG_METHOD_KIND", "unexpected method kind"}
	}
	if !compatible(entry.Route, call.Route) {
		return invalid("route mismatch")
	}
	if len(call.ContextRef) != 0 && !allowReference {
		return &Error{"UNAUTHORIZED", "unknown context"}
	}
	if call.ServiceOptions != nil && entry.OptionsSchema == nil {
		return &Error{"INVALID_ARGUMENT", "unexpected service options"}
	}
	if len(call.Payload) > maxPayload || len(call.ServiceOptions) > maxOptions ||
		len(call.ContextRef) > maxOptions {
		return &Error{"RESOURCE_EXHAUSTED", "request too large"}
	}
	return nil
}

func outcome(data []byte, err error) *pb.Result {
	if len(data) > maxPayload {
		err = &Error{"RESOURCE_EXHAUSTED", "response too large"}
	}
	if err == nil {
		return &pb.Result{Outcome: &pb.Result_Data{Data: data}}
	}
	var failure *Error
	if !errors.As(err, &failure) {
		failure = &Error{"HANDLER_ERROR", "handler failed"}
	}
	return &pb.Result{Outcome: &pb.Result_Error{Error: &pb.Failure{
		Code: failure.Code, Message: failure.Message,
	}}}
}

func ack() *pb.Result {
	return &pb.Result{Outcome: &pb.Result_Ack{Ack: &emptypb.Empty{}}}
}

func done() *pb.Result {
	return &pb.Result{Outcome: &pb.Result_Done{Done: &emptypb.Empty{}}}
}

// RouteFor derives the Gateway identity from a generated protobuf method descriptor.
func RouteFor(method protoreflect.MethodDescriptor) *pb.Route {
	return &pb.Route{
		Name: string(method.FullName()), Input: string(method.Input().FullName()),
		Output: string(method.Output().FullName()), ControlVersion: 3, ContractVersion: 1,
	}
}
