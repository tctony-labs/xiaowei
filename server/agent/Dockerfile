FROM rust:1.98.1-bookworm AS build
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p xiaowei-server-agent && \
    cp target/release/xiaowei-server-agent /xiaowei-server-agent

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /xiaowei-server-agent /xiaowei-server-agent
ENTRYPOINT ["/xiaowei-server-agent"]
