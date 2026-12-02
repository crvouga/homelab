# Disposable stand-in for a brand-new Ubuntu machine right after someone set
# up SSH on it: an SSH server and a non-root account that can use sudo, and
# nothing else (no Git, curl, Python, Ansible, mise, Bun). One stage per
# accepted Ubuntu release, each pinned by index digest so it runs natively on
# amd64 and arm64 hosts; RELEASE chooses one (features/fresh-box/support/
# boxes.ts passes the release under test). Test tooling only; never a fleet
# node image.
ARG RELEASE=26.04
FROM ubuntu:26.04@sha256:2431ef40ba297198424288808116592542a461063c4abe97e2bbe048582b8d49 AS ubuntu-26.04
FROM ubuntu:24.04@sha256:261d8cb462e9e7dba34577fd5e443220b1d9cc650157958bbab4523a5c5124e2 AS ubuntu-24.04
# hadolint ignore=DL3006
FROM ubuntu-${RELEASE}
RUN printf 'Acquire::Retries "5";\n' >/etc/apt/apt.conf.d/80-retries \
  && for attempt in 1 2 3; do apt-get update && break; test "$attempt" -lt 3 && sleep 10; done \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends sudo openssh-server && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --shell /bin/sh fleettest \
  && printf 'fleettest ALL=(ALL) NOPASSWD:ALL\n' >/etc/sudoers.d/fleettest && chmod 0440 /etc/sudoers.d/fleettest \
  && mkdir -p /run/sshd \
  && echo 'ANSIBLE_LOG_PATH=/tmp/fleet-ansible.log' >>/etc/environment
EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]
