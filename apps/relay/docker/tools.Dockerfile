# Tools the relay's tests and its converter use, kept off the development machine:
#   - GStreamer with the RTP, MP4 and Rust plugins (pcap -> playable file)
#   - ffmpeg with the WHIP output and `tc` (a publisher on a lossy network)
#
#   docker --context default build -t sc-relay-tools -f apps/relay/docker/tools.Dockerfile apps/relay/docker
FROM archlinux@sha256:2c5ac1ad1892a11f26b77c0de62d15556ab4b11e97c166db9706f13e35ab77a7
RUN pacman -Syu --noconfirm --needed \
      gstreamer gst-plugins-base gst-plugins-good gst-plugins-bad gst-plugins-rs gst-libav \
      gst-python python-gobject ffmpeg iproute2 \
    && pacman -Scc --noconfirm
