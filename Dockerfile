FROM node:26-slim AS web
WORKDIR /vault/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web ./
RUN npm run build

FROM rust:1-slim AS server
WORKDIR /vault
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY web/demo web/demo
RUN cargo build --release --locked --package vault-server
# A new volume takes over the owner of the folder it covers.
RUN mkdir /state

FROM gcr.io/distroless/cc-debian13:nonroot
COPY --from=server /vault/target/release/vault-server /vault-server
COPY --from=server --chown=nonroot:nonroot /state /state
COPY --from=web /vault/web/dist /web
VOLUME /state
EXPOSE 8080
ENTRYPOINT ["/vault-server", "--container", "--state", "/state", "--web", "/web", "--notes", "/notes"]
