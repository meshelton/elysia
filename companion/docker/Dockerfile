# A real OBS with nobody at the screen, for docker/run.sh.
#
# Arch Linux's obs-studio package is built with WebRTC (it depends on
# libdatachannel), so its OBS can send WHIP. Xvfb is the screen, Mesa draws
# in software, openbox is the window manager (OBS lists windows from the
# window manager's _NET_CLIENT_LIST), and xterm is the "game".
FROM archlinux:latest

RUN pacman -Syu --noconfirm --needed \
      obs-studio xorg-server-xvfb mesa openbox xterm xorg-xprop xorg-xwininfo \
      procps-ng ttf-dejavu \
 && pacman -Scc --noconfirm

RUN useradd --create-home player
USER player
WORKDIR /home/player

ENV DISPLAY=:99 \
    LIBGL_ALWAYS_SOFTWARE=1 \
    QT_QPA_PLATFORM=xcb

COPY --chown=player inside.sh /home/player/inside.sh
CMD ["bash", "/home/player/inside.sh"]
