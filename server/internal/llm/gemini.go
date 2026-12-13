package llm

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"iter"
	"net/http"
	"strings"

	"github.com/google/uuid"
	sdk "github.com/pkieltyka/go-llm"
	"google.golang.org/genai"
)

// go-llm has no native Gemini provider. Adapt streamGenerateContent to its stream events.
func geminiStream(
	ctx context.Context, httpClient *http.Client, base, key string,
) (chatStream, error) {
	// A shared proxy may be configured with the OpenAI /v1 suffix.
	base = strings.TrimSuffix(strings.TrimSuffix(base, "/v1"), "/v1beta")
	attempts := int32(1)
	client, err := genai.NewClient(ctx, &genai.ClientConfig{
		Backend: genai.BackendGeminiAPI, APIKey: key, HTTPClient: httpClient,
		HTTPOptions: genai.HTTPOptions{
			BaseURL: base, APIVersion: "v1beta",
			RetryOptions: &genai.HTTPRetryOptions{Attempts: &attempts},
		},
	})
	if err != nil {
		return nil, err
	}
	return func(ctx context.Context, req *sdk.Request) iter.Seq2[sdk.Event, error] {
		cfg := &genai.GenerateContentConfig{MaxOutputTokens: int32(req.MaxTokens)}
		if req.System != "" {
			cfg.SystemInstruction = &genai.Content{Parts: []*genai.Part{{Text: req.System}}}
		}
		if req.Temperature != nil {
			temp := float32(*req.Temperature)
			cfg.Temperature = &temp
		}
		if len(req.Tools) > 0 {
			tools := &genai.Tool{}
			for _, tool := range req.Tools {
				decl := &genai.FunctionDeclaration{
					Name: tool.Name, Description: tool.Description,
					ParametersJsonSchema: tool.InputSchema,
				}
				tools.FunctionDeclarations = append(tools.FunctionDeclarations, decl)
			}
			cfg.Tools = []*genai.Tool{tools}
		}
		return func(yield func(sdk.Event, error) bool) {
			history, err := geminiHistory(req)
			if err != nil {
				yield(nil, err)
				return
			}
			signatures := make(geminiSignatures)
			calls := 0
			var usage sdk.Usage
			chunks := client.Models.GenerateContentStream(ctx, req.Model, history, cfg)
			for chunk, err := range chunks {
				if err != nil {
					var apiError genai.APIError
					if errors.As(err, &apiError) {
						err = &sdk.ProviderError{Provider: "gemini", HTTPStatus: apiError.Code}
					}
					yield(nil, err)
					return
				}
				if u := chunk.UsageMetadata; u != nil {
					cached := int64(u.CachedContentTokenCount)
					thinking := int64(u.ThoughtsTokenCount)
					usage = sdk.Usage{
						InputTokens:     int64(u.PromptTokenCount) - cached,
						CacheReadTokens: cached,
						OutputTokens:    int64(u.CandidatesTokenCount) + thinking,
						ReasoningTokens: thinking,
						TotalTokens:     int64(u.TotalTokenCount),
					}
				}
				if len(chunk.Candidates) == 0 {
					continue
				}
				candidate := chunk.Candidates[0]
				if candidate == nil {
					yield(nil, errors.New("invalid Gemini candidate"))
					return
				}
				if candidate.Content != nil {
					for _, part := range candidate.Content.Parts {
						if part == nil {
							yield(nil, errors.New("invalid Gemini text part"))
							return
						}
						if part.FunctionCall != nil {
							if !emitGeminiCall(part, calls, signatures, yield) {
								return
							}
							calls++
							continue
						}
						if part.Thought || part.Text == "" {
							continue
						}
						if !yield(sdk.TextDelta{Text: part.Text}, nil) {
							return
						}
					}
				}
				end := sdk.MessageEnd{Usage: usage}
				switch candidate.FinishReason {
				case "":
					continue
				case genai.FinishReasonStop:
					end.StopReason = sdk.StopReasonEndTurn
					if calls > 0 {
						end.StopReason = sdk.StopReasonToolUse
						end.Raw = signatures
					}
				case genai.FinishReasonMaxTokens:
					end.StopReason = sdk.StopReasonMaxTokens
				default:
					yield(nil, errors.New("Gemini stopped without a text completion"))
					return
				}
				yield(end, nil)
				return
			}
		}
	}, nil
}

// Gemini signatures must follow their original function calls across turns.
type geminiSignatures map[string]string

func (geminiSignatures) ForProvider() string { return "gemini" }

func emitGeminiCall(part *genai.Part, index int, signatures geminiSignatures,
	yield func(sdk.Event, error) bool) bool {
	call := part.FunctionCall
	if call.ID == "" {
		call.ID = uuid.NewString()
	}
	if len(part.ThoughtSignature) != 0 {
		signatures[call.ID] = base64.StdEncoding.EncodeToString(part.ThoughtSignature)
	}
	if call.Args == nil {
		call.Args = map[string]any{}
	}
	args, err := json.Marshal(call.Args)
	if err != nil {
		yield(nil, err)
		return false
	}
	return yield(sdk.ToolCallStart{Index: index, ID: call.ID, Name: call.Name}, nil) &&
		yield(sdk.ToolCallDelta{Index: index, ArgsFragment: string(args)}, nil) &&
		yield(sdk.ToolCallEnd{Index: index}, nil)
}

func geminiHistory(req *sdk.Request) ([]*genai.Content, error) {
	signatures, _ := req.ProviderOptions.(geminiSignatures)
	var history []*genai.Content
	for _, msg := range req.Messages {
		content := &genai.Content{Role: string(genai.RoleUser)}
		if msg.Role == sdk.RoleAssistant {
			content.Role = string(genai.RoleModel)
		}
		for _, part := range msg.Parts {
			var item genai.Part
			switch p := part.(type) {
			case sdk.TextPart:
				item.Text = p.Text
			case sdk.ToolCallPart:
				call := &genai.FunctionCall{ID: p.ID, Name: p.Name}
				if err := json.Unmarshal(p.Args, &call.Args); err != nil {
					return nil, err
				}
				signature, err := base64.StdEncoding.DecodeString(signatures[p.ID])
				if err != nil {
					return nil, err
				}
				item.FunctionCall = call
				item.ThoughtSignature = signature
			case sdk.ToolResultPart:
				text, ok := p.Content[0].(sdk.TextPart)
				if !ok {
					return nil, errors.New("invalid tool result")
				}
				key := "output"
				if p.IsError {
					key = "error"
				}
				item.FunctionResponse = &genai.FunctionResponse{
					ID: p.ToolCallID, Name: p.Name, Response: map[string]any{key: text.Text},
				}
			default:
				return nil, errors.New("unsupported Gemini history part")
			}
			content.Parts = append(content.Parts, &item)
		}
		history = append(history, content)
	}
	return history, nil
}
