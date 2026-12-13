package llm

import (
	"context"
	"errors"
	"iter"
	"net/http"
	"strings"

	sdk "github.com/pkieltyka/go-llm"
	"google.golang.org/genai"
)

// go-llm has no native Gemini provider. Adapt streamGenerateContent to its text events.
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
		var history []*genai.Content
		for _, msg := range req.Messages {
			var role genai.Role = genai.RoleUser
			if msg.Role == sdk.RoleAssistant {
				role = genai.RoleModel
			}
			text := msg.Parts[0].(sdk.TextPart).Text
			history = append(history, genai.NewContentFromText(text, role))
		}
		return func(yield func(sdk.Event, error) bool) {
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
						if part == nil || part.FunctionCall != nil {
							yield(nil, errors.New("invalid Gemini text part"))
							return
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
