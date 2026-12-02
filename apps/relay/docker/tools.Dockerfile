# GStreamer for the relay: the live recorder runs in this image, and so do the
# converter and the tests' tools (ffmpeg with the WHIP output, `tc`).
#
#   docker --context default build -t sc-relay-tools -f apps/relay/docker/tools.Dockerfile apps/relay/docker
#
# Arch Linux because it packages GStreamer 1.28 and the Rust plugins
# (gst-plugins-rs 0.15.4: fragmented MP4 muxer, S3 sinks) as they are released.
# This image is fat (every plugin set); a production image would install only
# gstreamer, gst-plugins-base, -good, -bad-libs, gst-plugin-isobmff,
# gst-plugin-aws and gst-python.
FROM archlinux@sha256:2c5ac1ad1892a11f26b77c0de62d15556ab4b11e97c166db9706f13e35ab77a7 AS base
RUN pacman -Syu --noconfirm --needed \
      gstreamer gst-plugins-base gst-plugins-good gst-plugins-bad gst-plugins-rs gst-libav \
      gst-python python-gobject ffmpeg iproute2 \
    && pacman -Scc --noconfirm

# The S3 sinks of gst-plugins-rs 0.15.4 cannot make a request as shipped, in
# Arch's package or built from the tag: "No HTTP client was available to send
# this request". The plugin asks the AWS SDK for its 2023 behaviour, under which
# current SDK versions only offer the old hyper 0.14 client, which the plugin
# does not enable. Asking for the SDK's current behaviour, with its default
# HTTPS client enabled, fixes it. Two lines changed; see docs/spikes/mediasoup-relay.md.
FROM base AS aws-plugin
RUN pacman -Sy --noconfirm --needed rust git base-devel cmake clang pkgconf nasm
RUN git clone --depth 1 --branch 0.15.4 https://gitlab.freedesktop.org/gstreamer/gst-plugins-rs.git /src
WORKDIR /src
RUN sed -i 's|features = \["credentials-process", "rt-tokio"\]|features = ["credentials-process", "rt-tokio", "default-https-client"]|; s|features = \["rt-tokio", "sigv4a"\]|features = ["rt-tokio", "sigv4a", "default-https-client"]|' net/aws/Cargo.toml \
    && sed -i 's/aws_config::BehaviorVersion::v2023_11_09/aws_config::BehaviorVersion::latest/' net/aws/src/s3utils.rs \
    && cargo build --release -p gst-plugin-aws \
    && strip target/release/libgstaws.so

FROM base
COPY --from=aws-plugin /src/target/release/libgstaws.so /usr/lib/gstreamer-1.0/libgstaws.so
# Node, so that the relay itself can run in a container next to a publisher on a
# deliberately bad network (scripts/lossy-night.sh).
RUN pacman -Sy --noconfirm --needed nodejs && pacman -Scc --noconfirm
