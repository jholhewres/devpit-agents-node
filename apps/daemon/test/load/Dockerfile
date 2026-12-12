# What the node needs and nothing else, under an account of its own: the node does not run as root.
FROM ubuntu:24.04
RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends tmux git procps \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 1000 op || true
USER 1000
CMD ["/load/driver"]
