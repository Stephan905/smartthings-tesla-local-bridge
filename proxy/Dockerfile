FROM golang:1.24-bookworm AS build

WORKDIR /src
RUN git clone --depth 1 --branch v0.4.1 https://github.com/teslamotors/vehicle-command.git . \
  && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /usr/local/bin/tesla-http-proxy ./cmd/tesla-http-proxy

FROM gcr.io/distroless/static-debian12:nonroot

COPY --from=build /usr/local/bin/tesla-http-proxy /usr/local/bin/tesla-http-proxy

ENTRYPOINT ["tesla-http-proxy"]
