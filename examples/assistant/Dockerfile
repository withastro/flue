FROM node:24-trixie-slim

# bash and GNU coreutils come with the base image. Add the tools the agent uses.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /workspace
CMD ["sleep", "infinity"]
