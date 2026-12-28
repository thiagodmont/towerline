# Joining a router

Part of [the plan](../PLAN.md). Read it before you change how a machine joins its router and finds it again, or anything that a machine without a key can reach.

## Connecting them

1. **The router listens**: `towerline machines add` turns it on, or `towerline config set listen` (or the Settings page).
   Off by default. With no address given, there are two at most (TOW-49): the one the system sends from, so not a virtual
   machine's beside it, and a VPN's only when there is no other (TOW-50); and Tailscale's, when it runs. That one is known
   by its interface, which has an IPv6 address in Tailscale's own range too, since some internet providers give addresses
   like its IPv4 ones. This machine never starts listening on a café's Wi-Fi by itself.
   `listen` has them all, with commas, so what it listens on is always seen in the settings; a router from before doesn't
   start listening on Tailscale with an upgrade. `0.0.0.0` is every network the machine is on, and is only ever the user's own choice. A router with `listen` has the
   `machine` target. An address the machine doesn't have now (another Wi-Fi) is said and tried again; the agent serves
   everything else meanwhile. When its home address changed, it is found again (› Finding the router again).
2. **The router makes a code**: `towerline machines add` prints one command for the other machine. The code (`tl_…`, one
   word) holds each address, the whole fingerprint of the router's certificate, a secret of 128 random bits that works
   once, for 15 minutes, and a checksum: one cut or mistyped is known before anything is asked of the network. A machine
   that can't be added (its name, the port) leaves `listen` as it was. In a terminal the command waits, and says when the
   machine joined and when it is connected.
3. **The runner joins**: `towerline join <code>`, or `towerline join`, which asks for it. It tries every address at once,
   and goes on with the first that shows the right certificate: to any other it sends nothing. It gives the secret, and
   gets a key of its own. Each time it isn't connected, it looks for its router at all the addresses again, the same way.
   `towerline config unset router` ends it.
4. **Its name** is the one given to `machines add <name>`, or the one the machine says (its host's). The router takes that
   one only when it is a name (letters, digits, `-`), checks it after the secret, and puts a number after one that is taken: another machine's,
   one that may still join, or the router's own. A name that isn't one doesn't use the code.

The code may stay in a shell's history: once used, or after 15 minutes, it opens nothing.

## Finding the router again

A router's address at home changes when the Wi-Fi router gives it another (TOW-49). Its runners, which come back to
none of the addresses they know, must find it again, and it must listen at the new one, never on someone else's network.

- **The router follows its own home address only on the same network.** As it listens at the address it found there,
  it keeps a hash of the hardware address of its gateway, in `home.json` (`home.ts`; from `route` and `arp` on macOS,
  `/proc/net` on Linux). Its home is the network where it first listened there, or was last told to: another that gives it the same
  address (a café's) doesn't take its place. It looks every 30 seconds whether an address it listens on is gone (one it
  listened on doesn't say so). It knows its gateway's hardware address only once the system has it (the ARP table): a
  machine that sent nothing to its gateway since its address changed follows only once it does (a quiet Linux machine
  in a trial: none for a minute; at once with any traffic, then within 30 seconds). One that didn't know it as it began
  to listen keeps its home at its next look, once it does; one told where to listen then, that home in place of the one
  it had, while it still listens there. Left as it is (narrow): told so, then on another network that gives it the
  same address within the 30 seconds between two looks, that one is its home; `config set listen` at home again mends
  it. When that address is gone and it
  has another behind the same gateway, it changes `listen` as
  `config set listen` would, and says so. Behind another (a café) or none it doesn't: it is reached over Tailscale.
  Never an address it didn't find (one typed for another card), `0.0.0.0`, a name or Tailscale's. The hash tells which
  network this is and proves nothing: one that copies the gateway's hardware address gets a router that listens there,
  which still needs a code or a key. Android keeps both from its programs, so a phone never follows.
- **It tells its runners where it is** in each answer (`/next`, `addresses`): they keep those first, with the ones they
  had after, 8 at most, in `router.json`. That is the router's word, over its certificate.
- **A runner that reaches none asks its networks** (`find.ts`), at each one's broadcast address, on the router's ports: a
  random part and a proof made with the hash of its key, which the router keeps. It says neither the router nor the
  runner, so a phone says nothing it can be followed by on another network. Only a router that has that key's hash
  answers, with its port and a proof of its own. An answer is a hint all the same: the runner connects only where the
  router's certificate is (`reach`), and sends its key only then. At most 4 answers are tried, as often as it tries again.
- **The router hears these questions only on its home networks**, bound to their broadcast address (tried: macOS and
  Linux give it a broadcast sent there, and nothing sent to the machine alone), only from a machine on that network, and
  only while it listens there.

## Joining by name

`towerline join mac` needs no code, and a name proves nothing: anyone on the network may answer to it. So two people's
answers do (decided by the user on 2026-12-21: the new machine's number is typed on the router, rather than a yes there).

1. `towerline machines add` waits at a terminal, or the dashboard's Router page while it is seen. Only then may a
   machine ask by name, and the router be found by it. Without a terminal, with `--may-push`, once the command ends (5
   seconds after it is last heard), or its code is over, the paths are ones there aren't. One wait at a time: the last
   add asked for takes it, and the one before says it ended.
2. The new machine asks its network which router has that name; when no one answers, Tailscale (below); then the system
   for an address. It takes the certificate it is shown, tells that router its name and system, and gives a random part **sealed** (its hash). The router answers with
   its own random part, and only then does the machine open its seal.
3. Both make a number of six digits: a hash of the certificate as each saw it, all that the machine asked with, and both
   random parts. With another machine in between, there are two certificates, so two numbers. The seal keeps either end from choosing
   its part to make them the same: one ask has one chance in a million.
4. The person types the number the new machine shows on the router, which never shows its own, nor says it to anyone. A
   wrong one may be typed again: it tells nothing to the machine that asks.
5. **Then a yes on the new machine, default no**, once the router's screen shows `✓` and that number. The number convinces
   the router alone: a false one could answer that it was typed. The `✓` names the number, since one from an earlier try
   may still be on that screen (found by the security review on 2026-12-21). What was typed before the question isn't an answer. Nothing is written or started there before that yes.
6. The router then makes the code of that `machines add` anew and hands it over, and the machine joins with it as with any.
   The one printed ends. The machine takes it only when it is for the certificate whose number was compared.

- **One machine asks at a time, for 2 minutes, and 3 in all** for one `machines add`, however each ends: one that starts
  again until its number is another's has 3 chances in a million. A stranger can use them up; the code still works.
- **From another network, by its name on Tailscale** (TOW-42). `machines add` says that name too when this machine
  listens there, which may be another than Towerline's. It is asked of Tailscale's own name server (`100.100.100.100`,
  on every machine that runs it), with no `tailscale` command and no sign-in: a phone's Debian uses another server,
  which doesn't know these names (tried). Only a machine on Tailscale asks (one with an address in the same range from
  its provider isn't), and only an answer in Tailscale's range is taken. It is asked before the system, whose answer may
  be a café's. A hint all the same, as on the network: the number says whether it is the router. The name may have its
  owner's in it, so the router says it on that screen alone, and in no log, status or code.
- **Tailscale's word on who calls isn't used** (decided by the user on 2026-12-21). In the place of a key it would be
  weaker: whoever gets into that account would be sent the code. Beside it, it adds little, needs the `tailscale` command,
  and says nothing of those that connect at home. Tailscale's own access rules say who may reach the port (the docs have one).
- **To be found by its name, the router listens for a question on every network** (UDP, on its port), since a system gives
  a broadcast to no other socket. It is there only while it waits, answers only a machine on the network of its own home
  address, only for its name, and only with its port, and it closes when `listen` changes. (Tried: an Android phone finds a Mac so, and not by multicast.)
- **A code that lost its beginning isn't looked up** as a name, when it is longer than one (32 letters). A shorter end of
  one tells nothing of its secret but 32 bits of a checksum: the secret has the first 24 letters to itself.
- **What a machine calls itself is quoted on the router's screen**, and starts no line there: it could be a sentence.

## What protects it

What there is to protect (reviewed on 2026-12-21, TOW-49): **the code**, since a machine that joined receives the
repository of each job it runs, so a stranger must never join; and **the machines**, since a router decides what runs on
its runners, so one must never join a router that isn't its owner's.

| Who tries                                   | What stops them                                                                                            |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| One who listens, or changes what goes by    | TLS 1.3 only                                                                                               |
| One in between as a machine joins by name   | A number made of the certificate each saw, typed on the router, then a yes on the new machine              |
| Another site's page in the router's browser | The dashboard's key, and its own `Origin` on each change: adding, renaming, removing                       |
| One that answers for the router elsewhere   | A runner trusts its certificate alone; and the router follows its address only behind its gateway          |
| A false router, or one in between           | The certificate, checked by its fingerprint before anything is sent                                        |
| One who finds the address and wants in      | A code of 128 random bits, that works once, for 15 minutes, kept as a hash and in memory alone             |
| One who sends much, or tries often          | With no key and no good code, nothing it sends is read past its headers                                    |
| One who takes the router's list of machines | Keys are kept there as hashes                                                                              |
| A lost machine                              | `towerline machines remove`: its next request is refused, and so is any code it could join with            |
| One who copied the router's files           | `towerline machines remove --all`: every key and code ends, and the router's certificate is new            |
| Another machine at the router's address     | On another network that address may be anyone's: no certificate, no word sent                              |
| A runner that says what isn't so            | All it says is checked, and shown as text; its slots count up to 1000; and its free slots to those         |
| A runner that wants another project's code  | Its limit, when it has one, asked again where the commit leaves it (› Limiting a machine to some projects) |
| One that may push, after others' jobs       | Each job says which machine pushed it; any other is answered as one that isn't there                       |
| One that would host the router's standby    | Only the one that the router's user chose is told for whom, and is believed (docs/plan/machine-host.md)    |

- **The secret is in a header, checked before the body**: a join whose secret isn't good is refused unread, so no stranger's
  takes the place of a real one. With a good one, the body is 16 KB at most and has 5 seconds, and doesn't use the code
  when it is wrong. Failed tries aren't counted: no one guesses 128 bits, and a neighbour's tries would count against the
  owner's own machine. Bun can't limit how many connections are open; one that asks nothing is closed within seconds, and
  a flood of them could still slow the router down.
- **The agent's log says who joined, was refused or was removed**, and from where; a refused place (an address, or the /64
  of an IPv6 one) once an hour for each reason, 20 lines in all, since a removed runner goes on asking. Never a code or a key.
- **What a machine says of itself goes into Towerline's own sentences**, so its version must be one, and its system and
  processor a word each, on both ends.
- **Where it listens is what the settings said last**, however fast they change: a server opens only for the last change.
- **Tailscale changes nothing of this**: others may be on the same tailnet, so TLS and the keys are as on any network.
- **Not protected**: whoever can read the router's folder has its certificate's private key, and can pass for it to its
  runners; a runner's user can read the code of the jobs it is given (› Limiting a machine to some projects says which
  it may be given), and whoever controls the router controls what runs on its runners.
- **Only TLS.** The router makes its own certificate (P-256, kept in Towerline's folder, the user's alone), with no tool to
  install. A runner trusts that certificate only, by its fingerprint, the first time too: to any other it sends nothing and
  says why. Plain HTTP isn't answered. (Tried on 2026-12-18 with Bun alone, compiled, on a Mac and on an ARM phone's Debian.)
- **A key for each runner**, which the router keeps only as a hash, and the runner in a file of its own, never in
  `config.json`. `towerline machines remove phone` ends that one alone: its next request is refused, and what it ran is
  `lost`.
- **A key does little**: it asks for a job, reads the commit of a job it was given, and reports on that job. It can't queue
  or cancel a job, nor read the history, other jobs, other logs or the other machines. One that may push can queue jobs, and
  see and cancel those it queued, and no other (machines.md › The jobs pushed from a runner); one that replaces (`--replace`)
  cancels its branch's older jobs there, whoever queued them, as a push on the router does. These few paths are a server of their
  own on that address: the agent's API stays on its socket, and the dashboard on 127.0.0.1.
- **A router decides what runs on its runners**, as their user. Join only a router you trust, and give a runner a user
  account of its own. Pull requests from forks never go there (GitHub's machines only).
- **A job gets none of the runner's secrets**: its environment is the short list an agent is given, without any provider's
  key, or the runner's own.
