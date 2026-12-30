import { getFilePath } from '../helpers.js'

/**
 * darknet-backdoor.js — Installs backdoors on invaded darknet servers. Runs on home and exits when done.
 * Requires singularity access (SF4).
 *
 * ns.scan() hides darknet servers, so the routes come from the peer files that each darknet.js instance
 * sends to home (see PEERS_PREFIX in darknet.js).
 *
 * Only 2 backdoors are installed by default. In the game, each darknet backdoor above 2 adds 3% to the chance of
 * authentication timeouts (and can slow authentication down), which would hurt password cracking.
 *
 * Usage: run Tasks/darknet-backdoor.js [maxBackdoors]
 */

const PEERS_PREFIX = 'Temp/dnet-peers-' // Keep in sync with darknet.js
const ENTRY = 'darkweb'
const DEFAULT_MAX_BACKDOORS = 2
const SPAWN_DELAY = 50 // Time for the helper script to start the backdoor before we connect back to home
const INSTALL_TIME = 4500 // The game always takes 4s to backdoor a darknet server

/** Darknet servers can disappear at any time, and ns.getServer throws when the host no longer exists.
 * @param {NS} ns
 * @returns {Server|null} null if the server is gone or offline */
function getOnlineServer(ns, host) {
    try {
        const server = ns.getServer(host)
        return server.isOnline === false ? null : server
    } catch (e) { return null }
}

/** @param {NS} ns */
export async function main(ns) {
    if (!ns.singularity || typeof ns.singularity.installBackdoor !== 'function') {
        ns.print('SKIP: Singularity API (SF4) not available.')
        return
    }
    const maxBackdoors = Number(ns.args[0] ?? DEFAULT_MAX_BACKDOORS)

    // That script also moves the terminal connection, so running both at once could backdoor the wrong server
    while (ns.isRunning(getFilePath('/Tasks/backdoor-all-servers.js'), 'home')) await ns.sleep(1000)

    // Load the network map, dropping servers that no longer exist
    const peersOf = {}
    for (const file of ns.ls('home', PEERS_PREFIX)) {
        try {
            const { host, peers } = JSON.parse(ns.read(file))
            if (!getOnlineServer(ns, host)) ns.rm(file, 'home')
            else peersOf[host] = peers
        } catch (e) { ns.print(`Ignoring ${file}: ${e}`) }
    }
    if (!peersOf[ENTRY]) return ns.print(`No peers reported by ${ENTRY} yet.`)

    // Shortest route to each known server
    const routes = { [ENTRY]: [ENTRY] }
    const queue = [ENTRY]
    for (const host of queue)
        for (const peer of peersOf[host] ?? [])
            if (peer !== 'home' && !routes[peer]) {
                routes[peer] = [...routes[host], peer]
                queue.push(peer)
            }

    // Stasis-linked servers already count as backdoored, and are exempt from the limit
    let stasisLinked = []
    try { stasisLinked = ns.dnet.getStasisLinkedServers() } catch (e) { /* no dnet access */ }

    const known = new Set([...Object.keys(peersOf), ...Object.values(peersOf).flat()])
    const servers = [...known]
        .filter(s => s !== 'home' && s !== ENTRY && !stasisLinked.includes(s))
        .map(s => getOnlineServer(ns, s)) // Peer lists may still mention servers that no longer exist
        .filter(s => s !== null)
    let installed = servers.filter(s => s.backdoorInstalled).length

    // Deepest servers first: those benefit the most from a direct connection
    const targets = servers
        .filter(s => s.hasAdminRights && !s.backdoorInstalled && routes[s.hostname])
        .map(s => s.hostname)
        .sort((a, b) => routes[b].length - routes[a].length)
    ns.print(`${installed}/${maxBackdoors} darknet backdoors installed, ${targets.length} candidates.`)

    for (const target of targets) {
        if (installed >= maxBackdoors) break
        let pid = 0
        try {
            ns.singularity.connect('home')
            // The darknet changes over time, so any hop may fail
            if (!routes[target].every(hop => ns.singularity.connect(hop))) {
                ns.print(`Route to ${target} is outdated: ${routes[target].join(' > ')}`)
                continue
            }
            // A separate script is needed because this one must reconnect to home while the backdoor is installing
            pid = ns.run(getFilePath('/Tasks/backdoor-all-servers.js.backdoor-one.js'), 1, target)
            if (pid === 0) return ns.print('Not enough RAM to run the backdoor helper. Will try again later.')
            await ns.sleep(SPAWN_DELAY)
        } catch (e) {
            if (getOnlineServer(ns, target) && routes[target].every(hop => getOnlineServer(ns, hop))) throw e
            ns.print(`A server on the route to ${target} no longer exists: ${routes[target].join(' > ')}`)
            continue
        } finally {
            ns.singularity.connect('home')
        }
        await ns.sleep(INSTALL_TIME)
        if (getOnlineServer(ns, target)?.backdoorInstalled) {
            installed++
            ns.print(`Backdoor installed on ${target}`)
        } else ns.print(`Backdoor on ${target} not confirmed`)
    }
}
