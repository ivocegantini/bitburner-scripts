# Downloading the whole repository

If you manually `nano git-pull.js` from the terminal and copy the [contents of that script](https://raw.githubusercontent.com/alainbryden/bitburner-scripts/main/git-pull.js), you should be able to run it once and download the rest of the files I use. Early-game, many will be useless because they are only enabled by late-game features, but they shouldn't give you too many problems just being there.

# Running scripts

Scripts can mostly be run on their own, but are primarily designed to be orchestrated by `daemon.js`. If you `run daemon.js` from the terminal, it will start several other scripts.

# Customizing Script Behaviour (Basic)
Most scripts are designed to be configured via command line arguments. (Such as using `run host-manager.js --min-ram-exponent 8` to ensure no servers are purchased with less than 2^8 GB of RAM)

Default behaviours are to try to "balance" priorities and give most things an equal share of budget / RAM, but this isn't always ideal, especially in bitnodes that cripple one aspect of the game or the other. You can `nano` to view the script and see what the command line options are, or type e.g. `daemon.js --` (dash dash) and hit `<tab>` to get a pop-up auto-completion list. (Make sure your mouse cursor is over the terminal for the auto-complete to appear.)

Near the top of the initializer for `daemon.js`, there are a list of external scripts that are spawned initially, and periodically. Some of these can be commented out if you would rather not have that script run automatically (for example `work-for-factions` if you would like to manually choose how to spend your "focus" times.) Once you've downloaded this file, you should customize it with the default options you like, and comment out the external scripts you don't want to run.

## BN1 Challenge

`run daemon.js --challenge-bn1` plays for the achievement "Destroy BN1 with at most 128GB and 1 core". `Tasks/ram-manager.js` will stop at 128 GB of home RAM, and `ascend.js` will not buy home cores.
- It can only be enabled in BN1, while home is still within those limits. Otherwise a message is shown and the daemon runs normally.
- It stays active across augmentation installs and restarts (even without the flag), until you leave the BitNode. To give up on it, run `rm Flags/challenge-bn1.txt`.
- Purchased servers are not limited. Upgrades you buy manually in the game's UI cannot be blocked.

## Corporation

`run daemon.js --corporation` creates and manages a corporation (requires BN3 or SF3) by running `corporation.js`, which can also be run on its own. It needs about 28 GB of free RAM on home.
- It starts with Agriculture, then uses the money from each investment round to add Chemical, Tobacco, Pharmaceutical and Healthcare. After the 4th round it goes public and pays dividends.
- In BN3 or with SF3.3, everything is automatic. Otherwise, the corporation APIs must first be bought with corporation funds, so a few steps have to be done by hand. The script's log explains each one. When done, click the button in the log or use `run corporation.js --confirm` to continue.
- Outside of BN3, it waits until you have $150b to found the corporation.
- Dividends start at `--dividend-rate` (10% of profits), and are raised up to `--max-dividend-rate` (50%) while they pay less than `--target-income` ($1m/s).
- Once the corporation is worth $100t, each faction you're in is bribed once, with enough reputation to unlock donations after the next reset. Use `--no-bribes` to disable this.
- To change these options, start `corporation.js` yourself before `daemon.js`.
- It keeps running across augmentation installs (even without the flag), until you leave the BitNode. To stop, kill `corporation.js` and run `rm Flags/corporation-steps.txt`.

## Fast Finish

`run daemon.js --fast-finish` takes the fastest route to destroy the current BitNode. It stays active across augmentation installs (even without the flag), until you leave the BitNode. To stop, run `rm Flags/fast-finish.txt` and restart `daemon.js`.
- The route depends on the BitNode. Bladeburner is used in BN 2, 6, 7, 9, 10, 13 and 14 if you have access to it (BN6, BN7, SF6 or SF7), and hacking everywhere else. Use `--finish-route hacking` or `--finish-route bladeburner` to choose it yourself.
- The hacking route is managed by `finish-by-hacking.js`, which can also be run on its own. It gets The Red Pill (from Daedalus, from your gang in BN2, or from the darknet labyrinths in BN15), then hacks `w0r1d_d43m0n`. Once The Red Pill is installed, `daemon.js` switches to grinding hack XP.
- An alert is shown for each step that you must do by hand, such as buying and installing augmentations. On the hacking route, the instructions are in the tail window of `finish-by-hacking.js`, which opens by itself. After installing augmentations, run `daemon.js` again. Without SF4, joining factions, earning reputation and buying The Red Pill are manual too.
- The labyrinths in BN15 are not solved for you, and the last BlackOp of the Bladeburner route must be started by you.
- When everything is ready, you are asked to run `finish-by-hacking.js --destroy`. To skip that and go straight to another BitNode, use e.g. `--finish-next-bn 5` (hacking route only, requires SF4).

## IPvGO

`run go.js` plays IPvGO by itself, one game after another. It needs about 11 GB of free RAM. `daemon.js` starts it automatically once home has at least 64 GB.
- Use `run go.js --suggest` to play by yourself instead. The best moves are highlighted on the board (1 = best) whenever it's your turn. If `go.js` is already running, kill it first. If you start this before `daemon.js`, the daemon leaves it alone.
- With Source-File 14.2 (or 14.1 while in BN14), it also cheats by playing two moves at once when the odds are worth the risk. This needs another 10 GB of RAM. Use `--no-cheat` to disable it.
- By default, it plays the faction currently giving you the smallest bonus. Use e.g. `--opponent Daedalus --opponent Illuminati` to only play against some of them. Once you have The Red Pill, you can also use `--opponent w0r1d_d43m0n`.
- The default `--size` is 9. Smaller boards are quicker, but are a lot harder against Illuminati, who starts with a few routers.
- If it loses too often, increase `--think-time` (1000 milliseconds per move by default).
- A game already in progress is finished first, because abandoning it counts as a loss.

## Aliases

You may find it useful to set up one or more aliases with the default options you like rather than editing the file itself. (Pro-tip, aliases support tab-auto-completion). I personally use the following aliases:

- `alias git-pull="run git-pull.js"`
  - Makes auto-updating just a little easier.
- `alias start="run daemon.js -v --stock-manipulation --tail"`
  - This way I can just enter `start` in the terminal after each reset, and the rest is handled automatically.
- `alias stop="home; kill daemon.js -v --stock-manipulation; run kill-all-scripts.js"`
- `alias sscan="home; run scan.js"`
  - Makes it a little quicker to run this custom-scan routine, which shows the entire network, stats about servers, and provides handy links for jumping to servers or backdooring them.
- `alias do="run run-command.js"`
  - This lets you run ns commands from the terminal, such as `do ns.getPlayer()`, `do Object.keys(ns)` or `do ns.getServerMoneyAvailable('n00dles')`
- `alias reserve="run reserve.js"`
  - Doesn't save many keystrokes, but worth highlighting this script. You can run e.g. `reserve 100m` to globally reserve this much money. All scripts with an auto-spend component should respect this amount and leave it unspent. This is useful if e.g. you're saving up to buy something (SQLInject.exe, a big server, the next home RAM upgrade), saving money to spend at the casino, etc...
- `alias liquidate="home; run stockmaster.js --liquidate; run spend-hacknet-hashes.js --liquidate;"`
  - Quickly sell all your stocks and hacknet hashes for money so that you can spend it (useful before resetting)
- `alias facman="run faction-manager.js"`
  - Quickly see what augmentations you can afford to purchase. Then use `facman --purchase` to pull the trigger.
- alias buy-daemons="run host-manager.js --run-continuously --reserve-percent 0 --min-ram-exponent 19 --utilization-trigger 0 --tail"
  - This is an example of how to use host-manager to buy servers for you. In this example, we are willing to spend all our current money  (--reserve-percent 0) if it means buying a server with 2^19 GB ram or more (--min-ram-exponent), even if our scripts aren't using any RAM on the network (--utilization-trigger 0), 
- `alias spend-on-ram="run Tasks/ram-manager.js --reserve 0 --budget 1 --tail"`
- `alias spend-on-gangs="run gangs.js --reserve 0 --augmentations-budget 1 --equipment-budget 1 --tail"`
- `alias spend-on-sleeves="run sleeve.js --aug-budget 1 --min-aug-batch 1 --buy-cooldown 0 --reserve 0 --tail"`
  - Useful to run one or more of these (in your own priority order) after you've spent all you can on augmentations, before resetting.
-  alias spend-on-hacknet="run hacknet-upgrade-manager.js --interval 10 --max-payoff-time 8888h --continuous --tail"
  - Essentially spends a lot of money upgrading the hacknet. If it doesn't spend enough, increase the --max-payoff-time even more.
- alias hashes-to-bladeburner="run spend-hacknet-hashes.js --spend-on Exchange_for_Bladeburner_Rank --spend-on Exchange_for_Bladeburner_SP --liquidate --tail"
- alias hashes-to-corp-money="run spend-hacknet-hashes.js --spend-on Sell_for_Corporation_Funds --liquidate --tail"
- alias hashes-to-corp-research="run spend-hacknet-hashes.js --spend-on Exchange_for_Corporation_Research --liquidate --tail"
- alias hashes-to-corp="run spend-hacknet-hashes.js --spend-on Sell_for_Corporation_Funds --spend-on Exchange_for_Corporation_Research --liquidate --tail"
- alias hashes-to-hack-server="run spend-hacknet-hashes.js --liquidate --spend-on Increase_Maximum_Money --spend-on Reduce_Minimum_Security --spend-on-server"
 - Useful to set up hashes to automatically get spent on one or more things as you can afford them. Omit --liquidate if you want to save up hashes to spend yourself, and only want to spend them when you reach capacity to avoid wasting them.
- `alias stock="run stockmaster.js --fracH 0.001 --fracB 0.1 --show-pre-4s-forecast --noisy --tail --reserve 100000000"`
  - Useful in e.g. BN8 to invest all cash in the stock market, and closely track progress. _(Also reserves 100m to play blackjack at the casino so you can build up cash quickly. Pro-tip: Save if you win, and just reload (or soft-reset if you hate save-scumming) when you lose it all to get your money back.)_
- `alias crime="run crime.js --tail --fast-crimes-only"`
  - Start an auto-crime loop. (Requires SF4 a.k.a. Singularity access, like so many of my scripts.)
- `alias work="run work-for-factions.js --fast-crimes-only"`
  - Auto-work for factions. Will also do crime loops as deemed necessary. (Note, daemon will start this automatically as well)
- `alias start-tight="run daemon.js --looping-mode --recovery-thread-padding 30 --cycle-timing-delay 2000 --queue-delay 10 --stock-manipulation-focus --tail --silent-misfires --initial-max-targets 64"`
  - Let this be a hint as to how customizable some of these scripts are (without editing the source code). The above alias is powerful when you are end-of-bn and your hacking skill is very high (8000+), so hack/grow/weaken times are very fast (milliseconds). You can greatly increase productivity and reduce lag by switching to this `--looping-mode` which creates long-lived hack/grow/weaken scripts that run in a loop. This, in addition to the tighter cycle-timing makes them more vulnerable to misfiring (completing out-of-order), but adding recovery thread padding (a multiple on the number of grow/weaken threads to use) can quickly recover from misfires. Note that if you don't yet have enough home-ram to support such a high recovery-thread multiple, you can start lower (5 or 10) then buy more home ram and work your way up.

## Customizing Script Code (Advanced)

I encourage you to make a fork and customize scripts to your own needs / liking. Please don't make a PR back to me unless you truly think it's something all would benefit from. If you fork the repository, you can update the `git-pull.js` source to include your github account as the default, or set an alias that specifies this via command-line (e.g. `alias git-pull="run git-pull.js --github mygitusername --repository bitburner-scripts`). This way you can auto-update from your fork and only merge my latest changes when you're ready.


# Disclaimer

This is my own repository of scripts for playing Bitburner.
I often go to some lengths to make them generic and customizable, but am by no means providing these scripts as a "service" to the Bitburner community.
It's meant as an easy way for me to share code with friends, and track changes and bugs in my scripts.

- If you wish to use my scripts or copy from them, feel free!
- If you think you found a bug in them and want to let me know, awesome!
- Please don't be insulted if you make a feature request, bug report, or pull request that I decline to act on.
While I do like my work to be helpful to others and re-used, I am only willing to put so much effort into customizing it to others' specific needs or whims.
You should fork the code, and start tweaking it the way you want it to behave. That's more in the spirit of the game!

Hit up the Bitburner Discord with any questions: https://discord.gg/Wjrs92b3
Many helpful folks in there are familiar with my scripts or ones similar to them and can address your questions and concerns far quicker than I can.
