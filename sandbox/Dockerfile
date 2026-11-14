# Disk image for the ACA sandbox ("hands"): a plain Node + git toolbox with no secrets and no agent code.
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates bash coreutils \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 sandbox \
 && useradd --uid 10001 --gid 10001 --create-home --shell /bin/bash sandbox \
 && mkdir -p /workspace /var/lib/session \
 && chown -R 10001:10001 /workspace /var/lib/session

COPY hands-exec /usr/local/bin/hands-exec
RUN sed -i 's/\r$//' /usr/local/bin/hands-exec && chmod 0755 /usr/local/bin/hands-exec

USER 10001:10001
WORKDIR /workspace
ENV HOME=/home/sandbox
RUN git config --global user.name "sandbox" && git config --global user.email "sandbox@example.invalid" \
 && git config --global --add safe.directory '*'
CMD ["sleep", "infinity"]
