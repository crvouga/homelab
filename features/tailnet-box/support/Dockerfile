# Disposable stand-in for a manager or a worker on a private network: a stock
# Ubuntu that boots with systemd and has what the Tailscale play and the
# fleet firewall need (Ansible, its APT bindings, nftables, an SSH server).
# The play installs the pinned Tailscale itself. Pinned by index digest. Test
# tooling only; never a fleet node image.
FROM ubuntu:26.04@sha256:2431ef40ba297198424288808116592542a461063c4abe97e2bbe048582b8d49
RUN printf 'Acquire::Retries "5";\n' >/etc/apt/apt.conf.d/80-retries \
  && for attempt in 1 2 3; do apt-get update && break; test "$attempt" -lt 3 && sleep 10; done \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv ansible-core python3 python3-apt ca-certificates curl iproute2 nftables openssh-server sudo util-linux && rm -rf /var/lib/apt/lists/*
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
