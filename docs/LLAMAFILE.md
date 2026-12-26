# Single-file executable and command line

`npm run build:llamafile` packages the InfiniteContext command line and its
dependencies as one executable file that can be copied to another machine and
run without `npm install`.

The name comes from the [llamafile](https://github.com/Mozilla-Ocho/llamafile)
project, whose idea of a single file to copy and run it borrows. Unlike a real
llamafile, the result contains **no language model and no runtime**: it needs
Node.js 20 or newer on the machine, and it calls the OpenAI API for embeddings
and summaries.

## Building the executable

```bash
npm install
npm run build:llamafile
```

This compiles the project, installs the runtime dependencies pinned in
`package-lock.json` into a temporary directory, packs everything into
`build/infinite-context`, and runs the result once to check it. It needs network
access or a warm npm cache.

Run it, or copy it somewhere on your `PATH`:

```bash
./build/infinite-context --help
```

### What the file contains

The file is a POSIX shell script followed by a compressed archive. On its first
run it:

1. checks that Node.js 20 or newer is installed;
2. unpacks the archive into `$XDG_CACHE_HOME/infinite-context/<digest>`
   (`~/.cache/infinite-context/<digest>` by default);
3. starts the command line from there with your arguments.

Later runs start directly. The unpacked copy holds only the program, never your
memories, and can be deleted at any time; copies of older builds are not removed
automatically.

### Limitations

- It runs on Linux, macOS and Windows with WSL. It needs `sh`, `tar` and Node.js.
- The optional HNSW index is native code for the operating system and processor of
  the machine that built the file. Where it cannot be loaded, searches are exact
  instead, which is slower only for large collections.
- Google Drive storage is available to programs that use the library, not to the
  command line, so its client is left out.

## Command line

The same commands are available as:

- `./build/infinite-context <command>`, the executable described above;
- `npm start -- <command>` in a checkout, after `npm run build`;
- `npx infinite-context <command>` in a project that has the package installed.

`infinite-context --help` lists the commands and `infinite-context <command>
--help` the options of one.

### Configuration

Options can be given before or after the command. An option takes precedence
over its environment variables. Variables can also be set in a `.env` file in
the current directory.

| Option | Environment variable | Default |
| --- | --- | --- |
| `--base-path <dir>` | `INFINITE_CONTEXT_BASE_PATH`, then `STORAGE_BASE_PATH` | `~/.infinite-context` |
| `--embedding-model <model>` | `INFINITE_CONTEXT_EMBEDDING_MODEL` | `text-embedding-3-small` |
| `--llm-model <model>` | `INFINITE_CONTEXT_LLM_MODEL` | `gpt-3.5-turbo` |
| | `OPENAI_API_KEY` | |

A leading `~` in a directory stands for your home directory.

`store`, `retrieve`, `summarize` and `import --embed` need `OPENAI_API_KEY`. The
other commands work without it and never contact OpenAI.

Vectors from different embedding models cannot be compared: keep one model per
data directory.

### One process at a time

A data directory belongs to one process at a time. Commands that run at the same
time wait for each other, up to 10 seconds, using the file `cli.lock` in the
directory. An interactive session holds it until it ends. The lock does not cover
your own programs that use the library: do not run commands on a directory that
such a program has open.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The command did what it was asked to do |
| 1 | It failed; the reason is on standard error |
| 129, 130, 143 | It was interrupted by a hangup, Ctrl-C or a termination signal |

Pending changes are saved before the program ends, also after a failure or an
interruption.

### Storing and finding memories

```bash
infinite-context store "The meeting moved to Tuesday." --bucket work --domain planning --tags meeting,calendar
infinite-context retrieve "When is the meeting?" --min-score 0.3
infinite-context summarize "A long text..." --levels 2
infinite-context list --domain planning
```

`store <content>`

- `-b, --bucket <name>`: bucket name (default: `default`)
- `-d, --domain <domain>`: bucket domain (default: `general`)
- `-t, --tags <tags>`: comma-separated tags
- `-u, --user <id>`: user the memory belongs to
- `--no-summarize`: do not summarize the content
- `--tier <tier>`: preferred storage tier, 0 to 4 (default: 1, the local disk)

`retrieve <query>`

- `-b, --bucket <name>`: only buckets with this name
- `-d, --domain <domain>`: only buckets in this domain
- `-n, --max-results <number>`: maximum number of results (default: 5)
- `-s, --min-score <number>`: minimum similarity, 0 to 1 (default: 0.7). A
  question and the text that answers it often score between 0.3 and 0.6, so lower
  it if nothing is found.

`summarize <text>`

- `-l, --levels <number>`: levels of detail, 1 to 3 (default: 1). Level 1 is the
  briefest.

`list`

- the filters below
- `--include-expired`: include memories past their expiry date
- `--include-deleted`: include the markers left by deleted memories

### Filters

`list`, `redact`, `delete` and `export` select memories with these options. A
memory must match all that are given.

- `-u, --user <id>`
- `-d, --domain <domain>`
- `-b, --bucket <name>`
- `-t, --tags <tags>`: comma-separated; the memory must have all of them
- `--sensitivity <level>`: `public`, `internal`, `confidential` or `restricted`

### Erasing memories

```bash
infinite-context redact --domain planning --tags calendar --reason "no longer needed" --yes
infinite-context delete --user user-42 --yes
infinite-context verify
```

`redact` erases the content of matching memories and keeps a marker. `delete`
does the same and also hides the marker from listings. Both need at least one
filter, include expired memories, and cannot be undone. Without `--yes` they only
report how many memories match, and exit with code 1.

- `-r, --reason <text>`: reason recorded with the operation
- `--override-legal-hold`: also erase memories on legal hold. Without it they are
  kept, and the command exits with code 1 after erasing the others.
- `-y, --yes`: confirm

Backups and exported files made earlier still contain what they contained.

`verify` checks the chain of signed receipts that these operations leave.

### Backups

```bash
infinite-context backup --max-backups 5
infinite-context backups
infinite-context restore --overwrite
```

- `backup`: `-o, --output <dir>` sets the directory that holds the backups
  (default: `backups` in the data directory); `--max-backups <number>` removes the
  oldest ones beyond that number.
- `backups`: lists them; `--from <dir>` reads another directory.
- `restore [backup-id]`: restores the given backup, or the most recent one.
  `--from <dir>` reads another directory. A store that holds data is only
  replaced with `--overwrite`, which discards everything stored since.

### Export and import

```bash
infinite-context export memories.jsonl.gz --domain planning
infinite-context import memories.jsonl.gz --bucket imported
```

`export <file>` writes JSON, JSONL or CSV, chosen by the file name. It takes the
filters above, and:

- `-f, --format <format>`: `json`, `jsonl` or `csv`; must agree with the file name
- `-c, --compress`: compress with gzip and add `.gz` to the name
- `--no-embeddings`, `--no-summaries`: leave them out

An export holds chunks only, not profile memories. It is recorded with a
governance receipt.

`import <file>` reads such a file:

- `-b, --bucket <name>`, `-d, --domain <domain>`: where to put the chunks
- `--embed`: create missing embeddings, for files exported without them

### Monitoring

- `stats` shows the number and size of memories per domain and bucket, and the
  space left at each storage provider.
- `alerts` checks the limits now and shows what exceeds them.

### Interactive mode

`infinite-context interactive`, or `i`, reads one command per line:

```
> store The meeting moved to Tuesday.
Content stored with ID: 5d0c4b8e-...

> retrieve When is the meeting?
> summarize A long text...
> list
> stats
> alerts
> help
> exit
```

Everything after the command is its text; there are no options. Quotes around the
whole text are removed. Ctrl-D and `exit` leave.

Commands can also be piped in. They run in order, and the exit code is 1 if any
of them failed:

```bash
printf 'store First note\nstats\n' | infinite-context interactive
```

## Troubleshooting

- **"Node.js 20 or newer is required"**: install a current Node.js and make sure
  `node` is on your `PATH`.
- **"Permission denied"**: run `chmod +x infinite-context`; some file transfers
  drop the permission.
- **"This command needs an OpenAI API key"**: set `OPENAI_API_KEY`, or put it in a
  `.env` file in the directory you run the command from.
- **"Found 0 results"**: lower `--min-score`, and check that you use the same
  data directory and embedding model as when storing.
