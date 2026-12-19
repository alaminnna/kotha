# Stage 1: Build static-linked slim release binary
FROM rust:1.82-bookworm AS builder

WORKDIR /app

# Cache dependencies first
COPY Cargo.toml ./
RUN mkdir -p src && echo "fn main() {}" > src/main.rs \
    && cargo build --release \
    && rm -rf src

# Build real source
COPY src ./src
RUN touch src/main.rs && cargo build --release

# Stage 2: Minimal runtime image
FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 -s /usr/sbin/nologin kotha

WORKDIR /app
COPY --from=builder /app/target/release/kotha-chat /usr/local/bin/kotha-chat

USER kotha
ENV PORT=8080
EXPOSE 8080

CMD ["kotha-chat"]
