FROM debian:latest

RUN groupadd -g 4321 foo
RUN useradd -m -u 1234 -g 4321 foo

ARG LOCAL_GID
RUN getent group "$LOCAL_GID" >/dev/null || groupadd -g "$LOCAL_GID" bar
