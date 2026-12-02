# The vision worker's image: Node, ffmpeg, this package's sources and the Rust
# addon, built here for the image's own system (DESIGN.md, Risks: "Build for
# Linux x64 inside the vision pool's image").
#
# The build context is the repository root, as for Dockerfile.server:
#
#   docker build -f packages/vision/Dockerfile -t sc-vision .
#
# Stage 1 needs only Rust: Neon finds Node's symbols when the addon is loaded,
# so there are no Node headers and no node-gyp. It is built on Debian 12
# (bookworm, glibc 2.36); an addon runs on that C library or any newer one,
# so it loads in node:26-slim (Debian 13, glibc 2.41) and would also load in
# the renderer's bookworm image.
FROM rust:1.94.0-slim-bookworm AS addon
# A name for this stage's leftover image, so scripts/spike-image.sh can remove it.
LABEL sc-vision.stage=addon
WORKDIR /build
COPY crates/vision crates/vision
# --locked: exactly the versions in Cargo.lock.
RUN cargo build --release --locked --manifest-path crates/vision/Cargo.toml

# The same base as Dockerfile.server, so the two share their layers.
FROM node:26-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# Node runs the TypeScript sources directly, and the package has no
# dependencies to install: it uses only Node's standard library.
COPY packages/vision/package.json packages/vision/
COPY packages/vision/src packages/vision/src
COPY packages/vision/scripts/image-check.ts packages/vision/scripts/
COPY --from=addon /build/crates/vision/target/release/libsc_vision.so /app/native/sc-vision.node
ENV SC_VISION_ADDON=/app/native/sc-vision.node
ENV NODE_ENV=production
USER node
# Proves the image works: a generated recording through the offline pass in a
# supervised worker, and a crash survived. A real deployment replaces this
# command with whatever serves analysis jobs.
CMD ["node", "packages/vision/scripts/image-check.ts"]
