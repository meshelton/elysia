# The relay: Node, mediasoup's worker, and GStreamer with the handful of
# plugins the recorder and the converter use. Built from the repository root:
#
#   docker build -t sc-relay -f apps/relay/Dockerfile .
#
# Everything is pinned: base images by digest, Debian packages by a dated
# snapshot of the archive (snapshot.debian.org), the fragmented-MP4 muxer by
# its release tag and its own Cargo.lock, npm packages by the lockfile.
# Debian 13 ships GStreamer 1.26.2 but not GStreamer's Rust plugins, so the one
# we need (isofmp4mux, in gst-plugins-rs' "isobmff") is built here, unpatched.

ARG DEBIAN_SNAPSHOT=20261201T000000Z

# ---- isofmp4mux -----------------------------------------------------------------
FROM rust:1.94.0-slim-trixie@sha256:f7bf1c266d9e48c8d724733fd97ba60464c44b743eb4f46f935577d3242d81d0 AS fmp4
ARG DEBIAN_SNAPSHOT
RUN printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/%s trixie main\ndeb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/%s trixie-security main\n' "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" >/etc/apt/sources.list \
  && rm -f /etc/apt/sources.list.d/* \
  && apt-get -o Acquire::Retries=5 update \
  && apt-get install -y --no-install-recommends git ca-certificates pkg-config build-essential libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev \
  && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch 0.15.4 https://gitlab.freedesktop.org/gstreamer/gst-plugins-rs.git /src \
  && test "$(git -C /src rev-parse HEAD)" = 1afff3711855238433862c0ce3bf34918e500386
WORKDIR /src
# The tag's own Cargo.lock is stale (it names git sources its manifests no
# longer use), so `--locked` fails with it. Ours was resolved once, on
# 2026-12-02, and is what pins every crate.
COPY apps/relay/docker/gst-plugins-rs-0.15.4.Cargo.lock Cargo.lock
RUN cargo build --release --locked -p gst-plugin-isobmff && strip target/release/libgstisobmff.so

# ---- GStreamer's plugins --------------------------------------------------------
# Debian's plugin packages are whole sets with hundreds of megabytes of
# dependencies. The relay uses eight plugins; they are picked out here and the
# final image installs only the libraries they link to.
FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS plugins
ARG DEBIAN_SNAPSHOT
RUN printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/%s trixie main\ndeb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/%s trixie-security main\n' "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" >/etc/apt/sources.list \
  && rm -f /etc/apt/sources.list.d/* \
  && apt-get -o Acquire::Retries=5 update \
  && apt-get install -y --no-install-recommends gstreamer1.0-plugins-good gstreamer1.0-plugins-bad \
  && rm -rf /var/lib/apt/lists/*
RUN mkdir /plugins && cd /usr/lib/x86_64-linux-gnu/gstreamer-1.0 \
  && cp libgstudp.so libgstrtp.so libgstrtpmanager.so libgstmultifile.so \
        libgstpcapparse.so libgstvideoparsersbad.so libgstcodectimestamper.so libgstopusparse.so /plugins/ \
  # The one library of the "bad" set those link to. Its package would bring Mesa and LLVM with it (200 MB).
  && mkdir /libs && cp -a /usr/lib/x86_64-linux-gnu/libgstcodecparsers-1.0.so.0* /libs/

# ---- npm packages ---------------------------------------------------------------
FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS deps
RUN npm install -g pnpm@10.33.2
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/core/package.json packages/core/
COPY apps/relay/package.json apps/relay/
# mediasoup's install script downloads its prebuilt worker (pnpm-workspace.yaml allows it).
RUN pnpm install --frozen-lockfile --prod --filter "@smash-clips/relay..."

# ---- the relay ------------------------------------------------------------------
FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
ARG DEBIAN_SNAPSHOT
RUN printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/%s trixie main\ndeb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/%s trixie-security main\n' "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" >/etc/apt/sources.list \
  && rm -f /etc/apt/sources.list.d/* \
  && apt-get -o Acquire::Retries=5 update \
  && apt-get install -y --no-install-recommends \
       libgstreamer1.0-0 libgstreamer-plugins-base1.0-0 gstreamer1.0-tools \
       libopus0 python3-gi gir1.2-gstreamer-1.0 \
  && rm -rf /var/lib/apt/lists/* /usr/share/doc /usr/share/man /usr/share/locale
COPY --from=plugins /plugins/ /usr/lib/x86_64-linux-gnu/gstreamer-1.0/
COPY --from=plugins /libs/ /usr/lib/x86_64-linux-gnu/
COPY --from=fmp4 /src/target/release/libgstisobmff.so /usr/lib/x86_64-linux-gnu/gstreamer-1.0/
# Fails the build if an element the recorder or the converter names is missing.
RUN for element in udpsrc rtpjitterbuffer rtph264depay rtpopusdepay h264parse opusparse h264timestamper \
      isofmp4mux multifilesink pcapparse fdsrc fdsink; do \
      gst-inspect-1.0 --exists "$element" || { echo "missing GStreamer element: $element" >&2; exit 1; }; \
    done \
  && ! ldd /usr/lib/x86_64-linux-gnu/gstreamer-1.0/*.so | grep "not found" \
  && python3 -c 'import gi; gi.require_version("Gst", "1.0"); from gi.repository import Gst; Gst.init(None)'
WORKDIR /app
COPY --from=deps /app /app
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY apps/relay/package.json apps/relay/
COPY apps/relay/src apps/relay/src
COPY apps/relay/recorder apps/relay/recorder
RUN mkdir -p /var/spool/relay && chown node:node /var/spool/relay
ENV NODE_ENV=production RELAY_SPOOL_DIR=/var/spool/relay
USER node
EXPOSE 8787 44444/udp 44444/tcp
CMD ["node", "apps/relay/src/main.ts"]
