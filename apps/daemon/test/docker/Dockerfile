# A bare Ubuntu server: systemd as init, sudo and curl, and nothing the node needs.
FROM ubuntu:24.04
RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      systemd systemd-sysv dbus sudo curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# No console or device units in a container.
RUN systemctl mask systemd-udevd.service systemd-logind.service getty.target console-getty.service
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
