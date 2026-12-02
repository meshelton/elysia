# The live decoder (decode.py) with the GStreamer it needs: the RTP and UDP
# elements, the H.264 and Opus decoders, Python's bindings. Built from the
# repository root:
#
#   docker build -t sc-live-decoder -f packages/vision/live/Dockerfile .
#
# On a development machine whose own GStreamer lacks some of these, the API
# runs the decoder through this image (DETECTION_DECODER, docs/RUNNING.md). On
# the server the same packages belong in the API's own image (D47).
#
# Pinned like the relay's image: the base by digest, Debian's packages by a
# dated snapshot of the archive.

ARG DEBIAN_SNAPSHOT=20261201T000000Z

FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
ARG DEBIAN_SNAPSHOT
RUN printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/%s trixie main\ndeb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/%s trixie-security main\n' "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" >/etc/apt/sources.list \
  && rm -f /etc/apt/sources.list.d/* \
  && apt-get -o Acquire::Retries=5 update \
  && apt-get install -y --no-install-recommends python3 python3-gi gir1.2-gstreamer-1.0 gstreamer1.0-tools \
       gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-libav \
  && rm -rf /var/lib/apt/lists/* \
  && for e in udpsrc rtpjitterbuffer rtph264depay rtpopusdepay avdec_h264 opusdec videoscale videoconvert audioresample appsink; do \
       gst-inspect-1.0 "$e" >/dev/null || { echo "missing GStreamer element $e"; exit 1; }; done
COPY packages/vision/live/decode.py /app/decode.py
USER node
ENTRYPOINT ["python3", "/app/decode.py"]
