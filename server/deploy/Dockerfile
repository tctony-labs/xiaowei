FROM --platform=$BUILDPLATFORM golang:1.26.5 AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
COPY contracts/out/proto-server-go /src/contracts/out/proto-server-go
COPY contracts/out/proto-gateway-go /src/contracts/out/proto-gateway-go
COPY gateway/go /src/gateway/go
RUN go mod download
COPY server/cmd ./cmd
COPY server/internal ./internal
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -o /xiaowei-server ./cmd/server
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -o /xiaowei-healthcheck ./cmd/healthcheck

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /xiaowei-server /xiaowei-server
COPY --from=build /xiaowei-healthcheck /xiaowei-healthcheck
EXPOSE 10001
ENTRYPOINT ["/xiaowei-server"]
