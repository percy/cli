# @percy/cli-exec

Percy CLI commands for running a local snapshot server using [`@percy/core`](./packages/core).

## Commands
<!-- commands -->
* [`percy exec`](#percy-exec)
* [`percy exec:start`](#percy-execstart)
* [`percy exec:stop`](#percy-execstop)
* [`percy exec:ping`](#percy-execping)

### `percy exec`

Start and stop Percy around a supplied command

```
Usage:
  $ percy exec [options] -- <command>

Subcommands:
  exec:start [options]               Starts a locally running Percy process
  exec:stop [options]                Stops a locally running Percy process
  exec:ping [options]                Pings a locally running Percy process
  help [command]                     Display command help

Options:
  --parallel                         Marks the build as one of many parallel builds
  --partial                          Marks the build as a partial build

Percy options:
  -c, --config <file>                Config file path
  -d, --dry-run                      Print snapshot names only
  -P, --port [number]                Local CLI server port (default: 5338)
  -h, --allowed-hostname <hostname>  Allowed hostnames to capture in asset discovery
  --disallowed-hostname <hostname>   Disallowed hostnames to abort in asset discovery
  -t, --network-idle-timeout <ms>    Asset discovery network idle timeout
  --disable-cache                    Disable asset discovery caches
  --debug                            Debug asset discovery and do not upload snapshots

Global options:
  -v, --verbose                      Log everything
  -q, --quiet                        Log errors only
  -s, --silent                       Log nothing
  -l, --labels <string>              Associates labels to the build (ex: --labels=dev,prod )
  --help                             Display command help

Examples:
  $ percy exec -- echo "percy is running around this echo command"
  $ percy exec -- yarn test
```

### `percy exec:start`

Starts a locally running Percy process

```
Usage:
  $ percy exec:start [options]

Percy options:
  -c, --config <file>                Config file path
  -d, --dry-run                      Print snapshot names only
  -P, --port [number]                Local CLI server port (default: 5338)
  -h, --allowed-hostname <hostname>  Allowed hostnames to capture in asset discovery
  --disallowed-hostname <hostname>   Disallowed hostnames to abort in asset discovery
  -t, --network-idle-timeout <ms>    Asset discovery network idle timeout
  --disable-cache                    Disable asset discovery caches
  --debug                            Debug asset discovery and do not upload snapshots

Global options:
  -v, --verbose                      Log everything
  -q, --quiet                        Log errors only
  -s, --silent                       Log nothing
  -l, --labels <string>              Associates labels to the build (ex: --labels=dev,prod )
  --help                             Display command help

Examples:
  $ percy exec:start &> percy.log
```

### `percy exec:stop`

Stops a locally running Percy process

```
Usage:
  $ percy exec:stop [options]

Percy options:
  -P, --port [number]    Local CLI server port (default: 5338)

Global options:
  -v, --verbose          Log everything
  -q, --quiet            Log errors only
  -s, --silent           Log nothing
  -l, --labels <string>  Associates labels to the build (ex: --labels=dev,prod )
  -h, --help             Display command help
```

### `percy exec:ping`

Pings a locally running Percy process

```
Usage:
  $ percy exec:ping [options]

Percy options:
  -P, --port [number]    Local CLI server port (default: 5338)

Global options:
  -v, --verbose          Log everything
  -q, --quiet            Log errors only
  -s, --silent           Log nothing
  -l, --labels <string>  Associates labels to the build (ex: --labels=dev,prod )
  -h, --help             Display command help
```
<!-- commandsstop -->

## Server identity

`percy exec` gives the command a new secret on every run, in `PERCY_SERVER_TOKEN`. SDKs that
support it use the token to check that the server they reach is the CLI of this run, and the
token is never sent over HTTP. See the [API server](../core#api-server) for the headers.

`percy exec:start` runs apart from your tests, so it cannot hand them a token. To use one, set
`PERCY_SERVER_TOKEN` to the same random value (at least 32 printable characters without spaces)
for both the `exec:start` process and your tests.

## When Percy cannot start

If Percy fails to start because the port is already taken, `percy exec` checks the server on that
port:

- With a `PERCY_SERVER_TOKEN` already set (by an enclosing `percy exec`, or the token you gave
  `percy exec:start`), the server must prove it holds that token. If it does, your tests use it;
  if not, they are pointed at no server.
- Without a token, a server that answers as a Percy server is used, as before, with a warning.
  This keeps `percy exec:start` followed by `percy exec` working. Set the same
  `PERCY_SERVER_TOKEN` for both to have the server verified.

Otherwise, or when Percy is disabled or fails to start for another reason, the command still runs,
but `percy exec` sets `PERCY_SERVER_ADDRESS` to `http://percy-server-unavailable.invalid.:5338` so
that SDKs do not talk to whatever is on the port. The `.invalid` name never resolves, so no local
process can answer it, and SDKs report that Percy is not running. `PERCY_CLI_API` is set to the same
address unless you have set it yourself.

To run two independent `percy exec` builds on one host at once, give each its own `--port`, and
set `PERCY_CLI_API` to match it if your SDK reads that variable.
