# A real OBS with nobody at the screen, for docker/run.sh.
#
# Arch Linux's obs-studio package is built with WebRTC (it depends on
# libdatachannel), so its OBS can send WHIP. Xvfb is the screen, Mesa draws
# in software, openbox is the window manager (OBS lists windows from the
# window manager's _NET_CLIENT_LIST).
#
# Sound: PipeWire with pipewire-pulse and WirePlumber, started by sound.sh
# with no sound card (a null sink stands in for the speakers). PipeWire and
# not PulseAudio because it is what current desktops run, it runs fine with
# no screen and no system services, and the application capture plugin
# (the second route) needs it. `libpulse` is where `pactl` comes from.
# ffplay (part of ffmpeg, which OBS depends on) is the "game": one process
# with a window and a tone.
FROM archlinux:latest

RUN pacman -Syu --noconfirm --needed \
      obs-studio xorg-server-xvfb mesa openbox xterm xorg-xprop xorg-xwininfo \
      procps-ng ttf-dejavu \
      pipewire pipewire-pulse wireplumber libpulse dbus ffmpeg python \
 && pacman -Scc --noconfirm

# obs-pipewire-audio-capture, the build for OBS 33 and newer, kept outside
# OBS's plugin folder: inside.sh copies it in only for the plugin run.
ADD --checksum=sha256:c9bb89fffabb116753f07f5fcf576c12cdd3a2509ce1cb0beb74375d3802802a \
    https://github.com/dimtpap/obs-pipewire-audio-capture/releases/download/1.2.2/linux-pipewire-audio-1.2.2-33.tar.gz \
    /opt/obs-pipewire-audio-capture.tar.gz
RUN chmod a+r /opt/obs-pipewire-audio-capture.tar.gz

RUN useradd --create-home player
USER player
WORKDIR /home/player

ENV DISPLAY=:99 \
    LIBGL_ALWAYS_SOFTWARE=1 \
    QT_QPA_PLATFORM=xcb \
    XDG_RUNTIME_DIR=/tmp/runtime-player

COPY --chown=player inside.sh sound.sh tone.py /home/player/
CMD ["bash", "/home/player/inside.sh"]
