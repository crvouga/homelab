# Disposable stand-in for a worker that has the operating system packages the
# Ubuntu baseline installs (Ansible among them) and boots with systemd, so the
# monitoring agent's playbook runs as it does on a worker. D-Bus, logind and
# sudo are what a worker's user manager and the baseline's `become_user`
# need: the agent session limit is a unit of that user manager. Pinned by
# index digest. Test tooling only; never a fleet node image.
FROM ubuntu:26.04@sha256:2431ef40ba297198424288808116592542a461063c4abe97e2bbe048582b8d49
RUN printf 'Acquire::Retries "5";\n' >/etc/apt/apt.conf.d/80-retries \
  && for attempt in 1 2 3; do apt-get update && break; test "$attempt" -lt 3 && sleep 10; done \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session libpam-systemd sudo ansible-core ca-certificates python3 util-linux && rm -rf /var/lib/apt/lists/*
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
