import {
    getNsDataThroughFile, runCommand, waitForProcessToComplete, tryGetBitNodeMultipliers, getFilePath, disableLogs, log,
    formatMoney, formatNumberShort, formatDuration, getFastFinish, fastFinishWorkFile
} from './helpers.js'

/**
 * finish-by-hacking.js - Guides us through destroying the current BitNode by hacking w0r1d_d43m0n
 *
 * Started by `daemon.js --fast-finish`, but can also be run on its own. The steps are:
 *   1. Get The Red Pill. This depends on the BitNode: From Daedalus, from our gang (BN2), or from the darknet labyrinths (BN15)
 *   2. Install it, which reveals w0r1d_d43m0n
 *   3. Reach the hack level required by w0r1d_d43m0n, root it, and backdoor it
 *
 * With SF4, this joins the faction, works / donates for reputation, and buys The Red Pill by itself. Everything else is left to the
 * player (e.g. buying and installing other augmentations), who is alerted once for each step. Without SF4, more steps are manual.
 */
const redPill = "The Red Pill";
const neuroflux = "NeuroFlux Governor";
const worldDaemon = "w0r1d_d43m0n";
const daedalus = { name: "Daedalus", money: 100e9, hacking: 2500, combat: 1500 };
const gangFactions = ["Slum Snakes", "Tetrads", "The Syndicate", "The Dark Army", "Speakers for the Dead", "NiteSec", "The Black Hand"];
const portPrograms = ["BruteSSH.exe", "FTPCrack.exe", "relaySMTP.exe", "HTTPWorm.exe", "SQLInject.exe"];
// In BN15, each labyrinth only appears after installing the augmentation from the previous one, and the fifth one has The Red Pill.
const bn15Labyrinths = [
    { host: "th3_l4byr1nth", charisma: 300, aug: "The W1ngs of Icarus" },
    { host: "cru3l_l4byr1nth", charisma: 600, aug: "The B00ts of Perseus" },
    { host: "m3rc1l3ss_l4byr1nth", charisma: 1500, aug: "The H4mmer of Daedalus" },
    { host: "ub3r_l4byr1nth", charisma: 2500, aug: "The St4ff of Asclepius" },
    { host: "et3rn4l_l4byr1nth", charisma: 3000, aug: redPill },
];
// Used to hold on to the money needed for Daedalus. Not a round number, so we can recognize our own reserve if a reset prevented us from clearing it.
const reserveMarker = daedalus.money + 1;

const argsSchema = [
    ['destroy', false], // Destroy the BitNode now (all requirements must be met), then exit. Requires SF4.
    ['next-bn', 0], // BitNode to enter next. If set, the BitNode is destroyed as soon as possible, without asking. By default, uses daemon.js --finish-next-bn
    ['min-augs', 10], // Suggest installing augmentations once this many new ones can be installed, even if that isn't enough for Daedalus
    ['max-wait-hours', 4], // If the hack level or reputation we need is further away than this, suggest installing augmentations
    ['no-work', false], // Don't work for the faction selling The Red Pill
    ['update-interval', 10000], // How often to check on our progress (milliseconds)
];

let options, automated, failures, alerted, lastStatus, rates, purchasable, previousReserve, resetInfo, bitnodeMults;

export function autocomplete(data, _) {
    data.flags(argsSchema);
    return [];
}

/** @param {NS} ns **/
export async function main(ns) {
    options = ns.flags(argsSchema);
    disableLogs(ns, ['sleep', 'asleep', 'run', 'isRunning', 'scan']);
    const nextBn = options['next-bn'] || getFastFinish(ns)?.nextBn || 0;
    if (!Number.isInteger(nextBn) || nextBn < 0 || nextBn > 15)
        return log(ns, `ERROR: --next-bn must be a BitNode number (got ${nextBn}).`, true, 'error');
    resetInfo = ns.getResetInfo();
    automated = resetInfo.currentNode == 4 || resetInfo.ownedSF.has(4);
    failures = 0, alerted = new Set(), lastStatus = {}, rates = {}, purchasable = null, previousReserve = '0';
    if (options.destroy) return await destroyBitNode(ns, nextBn);

    if (ns.read(getFilePath('reserve.txt')) == String(reserveMarker)) releaseMoney(ns); // Left behind by a prior run
    ns.atExit(() => releaseMoney(ns));
    bitnodeMults = await getMultipliers(ns);
    log(ns, `INFO: Rota de hacking para destruir o BN${resetInfo.currentNode}. ` +
        (automated ? '' : 'Sem SF4, os passos de facção e augmentations serão manuais.'));
    while (true) {
        try { if (await update(ns, nextBn)) return; }
        catch (error) { // Most likely not enough free RAM to run a temporary script. Keep trying.
            log(ns, `WARNING: finish-by-hacking.js: ${String(error)}`, false, 'warning');
        }
        await ns.sleep(options['update-interval']);
    }
}

/** Do whatever brings us closer to destroying the BitNode. Returns true once there's nothing left to do.
 * @param {NS} ns **/
async function update(ns, nextBn) {
    const player = await getNsDataThroughFile(ns, 'ns.getPlayer()', '/Temp/player-info.txt');
    if (resetInfo.ownedAugs.has(redPill)) return await finishWorldDaemon(ns, player, nextBn);

    // Bought augmentations, including those not yet installed (stays empty if we have no way of knowing)
    const allAugs = await automate(ns, 'ns.singularity.getOwnedAugmentations(true)', '/Temp/player-augs-purchased.txt') ?? [];
    const queued = [...new Set(allAugs)].filter(a => !resetInfo.ownedAugs.has(a));
    if (queued.includes(redPill)) {
        releaseMoney(ns);
        manualStep(ns, 'install-red-pill', `Instalar ${redPill}`, [
            `${redPill} já foi comprada. Gaste o dinheiro que sobrou em augmentations de hacking e níveis de ${neuroflux}.`, ...installInstructions]);
    } else if (resetInfo.currentNode == 15) solveLabyrinths(ns, player, queued);
    else if (resetInfo.currentNode == 2) await pursueGang(ns, player);
    else await pursueDaedalus(ns, player, queued);
}

// --- HELPERS ---

const installInstructions = [`Depois instale: menu Augmentations > Install Augmentations.`, `Após o reset, inicie novamente: run daemon.js`];

/** Runs a command which requires singularity functions. Returns undefined if they can't be used, in which case the step is up to the player.
 * @param {NS} ns **/
async function automate(ns, command, fileName) {
    if (!automated) return undefined;
    try {
        const result = await getNsDataThroughFile(ns, command, fileName);
        failures = 0;
        return result;
    } catch (error) {
        if (++failures >= 3) { // Singularity functions need up to 16x as much RAM with a low level of SF4
            automated = false;
            log(ns, `WARNING: Não foi possível usar as funções de singularity (falta de RAM?). Os próximos passos serão manuais.`, true, 'warning');
        }
        throw error;
    }
}

/** Shows the player instructions for something they must do in this script's tail window, with a popup pointing to it.
 * Only alerts once for each id, until the next reset.
 * @param {NS} ns **/
function manualStep(ns, id, title, instructions) {
    const header = `===== PASSO MANUAL: ${title} =====`;
    // Old log entries are eventually discarded, so print the instructions again if they're gone and still relevant
    if (!alerted.has(id) || !ns.getScriptLogs().some(entry => entry.includes(header)))
        log(ns, '\n' + [header, ...instructions].join('\n') + '\n');
    if (alerted.has(id)) return;
    alerted.add(id);
    try { ns.ui.openTail(); } catch { /* The instructions can still be found in the log */ }
    ns.alert(`Há um passo manual a fazer. Veja as instruções na janela de log (tail) do ${ns.getScriptName()}.`);
}

/** Log what we're waiting for, but only if that has changed, or once every minute.
 * @param {NS} ns **/
function status(ns, id, message) {
    if (lastStatus.id == id && Date.now() - lastStatus.time < 60000) return;
    lastStatus = { id, time: Date.now() };
    log(ns, `INFO: ${message}`);
}

/** Estimate the time (in milliseconds) until some value reaches its target, or null if it's too early to tell. */
function getEta(id, value, target, minSampleTime = 5 * 60 * 1000) {
    if (value >= target) return 0;
    const now = Date.now();
    const rate = rates[id] ??= { current: { time: now, value }, previous: null };
    if (value < rate.current.value) { // Lost progress, so prior measurements are meaningless
        delete rates[id];
        return null;
    }
    if (now - rate.current.time > 2 * minSampleTime) { // Regularly start over, so that we notice when progress gets faster or slower
        rate.previous = rate.current;
        rate.current = { time: now, value };
    }
    const start = now - rate.current.time >= minSampleTime ? rate.current : rate.previous;
    if (!start) return null;
    return value > start.value ? (target - value) * (now - start.time) / (value - start.value) : Number.POSITIVE_INFINITY;
}

/** Estimate the time until we reach some hack level. Levels are logarithmic, so this has to be based on XP. */
function getHackLevelEta(player, targetLevel) {
    if (player.skills.hacking >= targetLevel) return 0;
    if (player.skills.hacking < 50) return null; // Low levels are rounded too much to be able to determine the multiplier
    const multiplier = player.skills.hacking / (32 * Math.log(player.exp.hacking + 534.6) - 200);
    return getEta('hack-xp', player.exp.hacking, Math.exp((targetLevel / multiplier + 200) / 32) - 534.6);
}

const formatEta = eta => eta == null ? 'calculando...' : eta > 30 * 24 * 3600 * 1000 ? 'mais de 30 dias' : formatDuration(eta);
const isTooSlow = eta => eta != null && eta > options['max-wait-hours'] * 3600 * 1000;

/** Get the multipliers we need. Without SF5, they aren't available, so fall back to the known ones (those not listed are 1). */
async function getMultipliers(ns) {
    const bitNode = resetInfo.currentNode;
    const bn12 = 1.02 ** ((resetInfo.ownedSF.get(12) ?? 0) + 1); // BN12 gets harder each time
    return await tryGetBitNodeMultipliers(ns) ?? {
        DaedalusAugsRequirement: { 6: 35, 7: 35, 12: Math.floor(Math.min(30 + bn12, 40)), 15: 20 }[bitNode] ?? 30,
        AugmentationRepCost: { 3: 3, 10: 2, 12: bn12 }[bitNode] ?? 1,
        FactionWorkRepGain: { 2: 0.5, 4: 0.75, 12: 1 / bn12, 13: 0.6, 14: 0.2 }[bitNode] ?? 1,
    };
}

/** Stop other scripts from spending the money needed to join Daedalus. @param {NS} ns **/
function holdMoney(ns) {
    const reserve = ns.read(getFilePath('reserve.txt'));
    if (Number(reserve || 0) >= daedalus.money) return; // Already reserved
    previousReserve = reserve || '0';
    ns.write(getFilePath('reserve.txt'), String(reserveMarker), "w");
    log(ns, `INFO: Reservando ${formatMoney(daedalus.money)} para o convite da facção ${daedalus.name}.`);
}

/** @param {NS} ns **/
function releaseMoney(ns) {
    if (ns.read(getFilePath('reserve.txt')) == String(reserveMarker))
        ns.write(getFilePath('reserve.txt'), previousReserve, "w");
}

// --- STEP 1: GET THE RED PILL ---

/** @param {NS} ns **/
async function pursueDaedalus(ns, player, queued) {
    if (player.factions.includes(daedalus.name)) {
        releaseMoney(ns); // The money is only needed to be invited
        return await earnRedPill(ns, player, daedalus.name, true);
    }
    const missingAugs = bitnodeMults.DaedalusAugsRequirement - resetInfo.ownedAugs.size;
    if (missingAugs > 0) return await suggestAugmentations(ns, player, queued, missingAugs);

    const { hacking, strength, defense, dexterity, agility } = player.skills;
    const hasSkill = hacking >= daedalus.hacking || Math.min(strength, defense, dexterity, agility) >= daedalus.combat;
    if (hasSkill || hacking >= 0.9 * daedalus.hacking) holdMoney(ns);
    if (!hasSkill) {
        const eta = getHackLevelEta(player, daedalus.hacking);
        status(ns, 'daedalus-hack', `Aguardando hacking ${hacking} / ${daedalus.hacking} para ${daedalus.name} (ETA: ${formatEta(eta)})`);
        return suggestHackingAugs(ns, eta, daedalus.hacking);
    }
    if (player.money < daedalus.money)
        return status(ns, 'daedalus-money', `Aguardando ${formatMoney(player.money)} / ${formatMoney(daedalus.money)} para ${daedalus.name}`);
    if (!automated)
        return manualStep(ns, 'join-daedalus', `Entrar na facção ${daedalus.name}`, [
            `Os requisitos foram atingidos. O convite deve chegar em instantes: aceite-o no menu Factions.`,
            `Não gaste o dinheiro antes disso: é preciso ter ${formatMoney(daedalus.money)}.`]);
    if (!await joinIfInvited(ns, [daedalus.name]))
        status(ns, 'daedalus-invite', `Requisitos atingidos. Aguardando o convite da facção ${daedalus.name}...`);
}

/** Join the first of these factions that has invited us. Returns its name, if any. @param {NS} ns **/
async function joinIfInvited(ns, factions) {
    const invites = await automate(ns, 'ns.singularity.checkFactionInvitations()', '/Temp/player-faction-invites.txt') ?? [];
    const faction = factions.find(f => invites.includes(f));
    if (!faction || !await automate(ns, `ns.singularity.joinFaction(${JSON.stringify(faction)})`, '/Temp/join-faction.txt')) return null;
    log(ns, `SUCCESS: Entrou na facção ${faction}`, true, 'success');
    return faction;
}

/** In BN2, the gang faction sells The Red Pill, and we earn reputation with it through the gang's respect.
 * @param {NS} ns **/
async function pursueGang(ns, player) {
    const gangFaction = await getNsDataThroughFile(ns, 'ns.gang.inGang() ? ns.gang.getGangInformation().faction : false', '/Temp/gang-faction.txt');
    if (gangFaction) return await earnRedPill(ns, player, gangFaction, false);
    if (gangFactions.some(f => player.factions.includes(f)) || await joinIfInvited(ns, gangFactions))
        return status(ns, 'create-gang', `Aguardando o gangs.js criar a gangue...`);
    if (automated) return status(ns, 'gang-invite', `Aguardando o convite de uma facção que permita criar uma gangue...`);
    manualStep(ns, 'join-gang', `Entrar em uma facção de gangue`, [
        `No BN2, a facção da sua gangue vende ${redPill}. A mais fácil é Slum Snakes:`,
        `tenha 30 em cada atributo de combate, karma -9 (cometa crimes) e $1m. Depois aceite o convite no menu Factions.`,
        `O gangs.js cria e gerencia a gangue em seguida.`]);
}

/** Get enough reputation with the faction to buy The Red Pill, then buy it (it costs no money).
 * @param {NS} ns
 * @param {boolean} canWork - False for a gang faction, since those don't allow faction work or donations **/
async function earnRedPill(ns, player, faction, canWork) {
    const estimatedRep = 2.5e6 * bitnodeMults.AugmentationRepCost;
    if (!automated)
        return manualStep(ns, 'buy-red-pill', `Comprar ${redPill}`, [
            canWork ? `Trabalhe para ${faction} (Hacking Contracts) até ter ${formatNumberShort(estimatedRep)} de reputação. Se a opção de doação estiver liberada, doar é mais rápido.` :
                `Aguarde a gangue acumular ${formatNumberShort(estimatedRep)} de reputação com ${faction}.`,
            `Então compre ${redPill} na página da facção (não custa dinheiro).`, ...installInstructions]);

    const strFaction = JSON.stringify(faction);
    const { rep, favor, requiredRep } = await automate(ns, `({ rep: ns.singularity.getFactionRep(${strFaction}), ` +
        `favor: ns.singularity.getFactionFavor(${strFaction}), requiredRep: ns.singularity.getAugmentationRepReq("${redPill}") })`, '/Temp/red-pill-progress.txt');
    if (rep >= requiredRep) {
        if (await automate(ns, `ns.singularity.purchaseAugmentation(${strFaction}, "${redPill}")`, '/Temp/buy-red-pill.txt'))
            return log(ns, `SUCCESS: ${redPill} comprada de ${faction}!`, true, 'success'); // We'll be asked to install it on the next update
        return log(ns, `WARNING: Falha ao comprar ${redPill} de ${faction}. Tentando novamente...`, false, 'warning');
    }
    const eta = getEta('reputation', rep, requiredRep);
    status(ns, 'reputation', `Reputação com ${faction}: ${formatNumberShort(rep)} / ${formatNumberShort(requiredRep)} (ETA: ${formatEta(eta)})`);
    if (!canWork) return;

    const favorToDonate = await getNsDataThroughFile(ns, 'ns.getFavorToDonate()', '/Temp/favor-to-donate.txt');
    if (favor >= favorToDonate) {
        const required = Math.ceil((requiredRep - rep) * 1e6 / player.mults.faction_rep / bitnodeMults.FactionWorkRepGain) + 1;
        const amount = Math.floor(Math.min(required, player.money - Number(ns.read(getFilePath('reserve.txt')) || 0)));
        if (amount > 1e6 && await automate(ns, `ns.singularity.donateToFaction(${strFaction}, ${amount})`, '/Temp/donate.txt'))
            log(ns, `SUCCESS: Doou ${formatMoney(amount)} para ${faction} (faltavam ${formatMoney(required)})`, amount == required);
        if (amount == required) return;
    } else if (isTooSlow(eta)) {
        const favorGain = await automate(ns, `ns.singularity.getFactionFavorGain(${strFaction})`, '/Temp/favor-gain.txt');
        if (favor + favorGain >= favorToDonate)
            manualStep(ns, 'unlock-donations', `(Opcional) Instalar augmentations para liberar doações`, [
                `Trabalhar até ${formatNumberShort(requiredRep)} de reputação com ${faction} ainda deve levar ${formatEta(eta)}.`,
                `Ao instalar augmentations agora, você terá favor suficiente para comprar a reputação com doações (cerca de ` +
                `${formatMoney(requiredRep * 1e6 / player.mults.faction_rep / bitnodeMults.FactionWorkRepGain)}).`,
                `Só vale a pena se você conseguir esse dinheiro mais rápido. Será preciso atingir os requisitos da facção novamente.`, ...installInstructions]);
    }
    if (!options['no-work']) await workForFaction(ns, faction);
}

/** Make sure that the player is working for this faction. @param {NS} ns **/
async function workForFaction(ns, faction) {
    ns.write(fastFinishWorkFile, String(Date.now()), "w"); // Tells work-for-factions.js to stay out of the way
    const work = await automate(ns, 'ns.singularity.getCurrentWork()', '/Temp/current-work.txt');
    if (work?.type == "FACTION" && work.factionName == faction || work?.type == "GRAFTING") return; // Interrupting grafting would waste its cost
    const needsFocus = !resetInfo.ownedAugs.has("Neuroreceptor Management Implant");
    if (await automate(ns, `ns.singularity.workForFaction(${JSON.stringify(faction)}, "hacking", ${needsFocus})`, '/Temp/work-for-faction.txt'))
        log(ns, `INFO: Trabalhando para ${faction}.`);
    else log(ns, `WARNING: Falha ao começar a trabalhar para ${faction}.`, false, 'warning');
}

/** @param {NS} ns **/
function solveLabyrinths(ns, player, queued) {
    const { host, charisma, aug } = bn15Labyrinths.find(lab => !resetInfo.ownedAugs.has(lab.aug));
    if (queued.includes(aug))
        return manualStep(ns, `install-${aug}`, `Instalar ${aug}`, [`O próximo labirinto só aparece depois de instalar ${aug}.`, ...installInstructions]);
    status(ns, host, `Próximo labirinto: ${host} (carisma ${player.skills.charisma} / ${charisma})`);
    manualStep(ns, host, `Resolver o labirinto ${host}`, [
        `No BN15, ${redPill} não é vendida por ${daedalus.name}: ela está no labirinto ${bn15Labyrinths.at(-1).host}, no fundo da darknet.`,
        `Agora é a vez de ${host}, que exige ${charisma} de carisma (você tem ${player.skills.charisma}).`,
        `Ao resolvê-lo, abra o arquivo .cache "the_great_work" para receber: ${aug}.`, ...installInstructions]);
}

// --- SUGGESTIONS ABOUT AUGMENTATIONS ---

/** Tell the player when it's worthwhile to install augmentations, on the way to the number required by Daedalus.
 * @param {NS} ns **/
async function suggestAugmentations(ns, player, queued, missing) {
    const progress = `${resetInfo.ownedAugs.size} / ${bitnodeMults.DaedalusAugsRequirement} augmentations instaladas para ${daedalus.name}`;
    if (!automated)
        return manualStep(ns, 'augs', `Comprar e instalar augmentations`, [`${progress}. Faltam ${missing} (diferentes).`,
            `Entre em facções, trabalhe por reputação e compre augmentations, da mais cara para a mais barata. Priorize as de hacking e de reputação.`,
            `É melhor instalar em grupos de cerca de ${options['min-augs']}, pois cada compra encarece a próxima.`, ...installInstructions]);
    const affordable = await getAffordableAugs(ns, player, queued);
    const total = queued.length + affordable.length;
    status(ns, 'augs', `${progress}. Compradas: ${queued.length}, ao alcance: ${affordable.length}`);
    if (total < missing && total < options['min-augs']) return;
    manualStep(ns, total >= missing ? 'augs-daedalus' : 'augs', `Comprar e instalar ${total} augmentations`, [
        `${progress}. ` + (total >= missing ? `Com estas ${total}, o requisito será atingido.` : `Com estas ${total}, ainda faltarão ${missing - total}.`),
        ...(affordable.length == 0 ? [] : [`Compre nesta ordem (cada compra encarece a próxima):`, ...affordable.map(a => ` - ${a.name} (${a.faction})`)]),
        `Venda suas ações antes, se tiver: run stockmaster.js --liquidate`, ...installInstructions]);
}

/** Get as many new augmentations as we have the money and reputation for, in the order they should be bought.
 * @param {NS} ns **/
async function getAffordableAugs(ns, player, queued) {
    if (purchasable && Date.now() - purchasable.time < 60000) return purchasable.augs;
    const owned = new Set([...resetInfo.ownedAugs.keys(), ...queued, neuroflux]);
    const factions = await automate(ns, `${JSON.stringify(player.factions)}.map(f => ({ name: f, rep: ns.singularity.getFactionRep(f), ` +
        `augs: ns.singularity.getAugmentationsFromFaction(f) }))`, '/Temp/joined-faction-augs.txt') ?? [];
    const names = [...new Set(factions.flatMap(f => f.augs))].filter(a => !owned.has(a));
    const details = await automate(ns, `${JSON.stringify(names)}.map(a => ({ name: a, price: ns.singularity.getAugmentationPrice(a), ` +
        `rep: ns.singularity.getAugmentationRepReq(a), prereqs: ns.singularity.getAugmentationPrereq(a) }))`, '/Temp/joined-faction-aug-details.txt') ?? [];
    const candidates = details.map(a => ({ ...a, faction: factions.find(f => f.augs.includes(a.name) && f.rep >= a.rep)?.name }))
        .filter(a => a.faction).sort((a, b) => a.price - b.price);
    const augs = selectAffordable(candidates, owned, player.money, [1.9, 1.824, 1.786, 1.767][Math.min(3, resetInfo.ownedSF.get(11) ?? 0)]);
    purchasable = { time: Date.now(), augs };
    return augs;
}

/** Take the cheapest augmentations for as long as we can afford all of them.
 * @param candidates - Sorted from cheapest to most expensive **/
export function selectAffordable(candidates, owned, money, priceIncrease) {
    let selected = [];
    for (let i = 0; i < candidates.length; i++) {
        const aug = candidates[i];
        if (selected.includes(aug) || !aug.prereqs.every(p => owned.has(p) || selected.some(s => s.name == p))) continue;
        const order = getPurchaseOrder([...selected, aug]);
        if (order.reduce((total, a, n) => total + a.price * priceIncrease ** n, 0) > money) continue;
        selected = order;
        i = -1; // This may be the prerequisite of a cheaper one that we've skipped
    }
    return selected;
}

/** The most expensive should be bought first, but prerequisites have to be bought before whatever depends on them. */
function getPurchaseOrder(augs) {
    const order = [];
    const add = aug => {
        if (order.includes(aug)) return;
        augs.filter(a => aug.prereqs.includes(a.name)).forEach(add);
        order.push(aug);
    };
    [...augs].sort((a, b) => b.price - a.price).forEach(add);
    return order;
}

/** If reaching a hack level takes too long, more augmentations are the way to go, since levels need exponentially more XP.
 * @param {NS} ns **/
function suggestHackingAugs(ns, eta, targetLevel) {
    if (!isTooSlow(eta) || Date.now() - resetInfo.lastAugReset < 30 * 60 * 1000) return; // XP gains still speed up a lot right after a reset
    manualStep(ns, `slow-${targetLevel}`, `Instalar augmentations para subir hacking mais rápido`, [
        `No ritmo atual, chegar a ${targetLevel} de hacking deve levar ${formatEta(eta)}.`,
        `Compre augmentations que aumentem hacking e hacking exp, e depois níveis de ${neuroflux}.`, ...installInstructions]);
}

// --- STEPS 2 AND 3: HACK w0r1d_d43m0n ---

/** @param {NS} ns **/
async function finishWorldDaemon(ns, player, nextBn) {
    const requiredHack = await getNsDataThroughFile(ns, `ns.getServerRequiredHackingLevel("${worldDaemon}")`, '/Temp/world-daemon-hack-level.txt');
    const isRooted = await rootWorldDaemon(ns);
    if (player.skills.hacking < requiredHack) {
        const eta = getHackLevelEta(player, requiredHack);
        status(ns, 'world-daemon-hack', `Aguardando hacking ${player.skills.hacking} / ${requiredHack} para ${worldDaemon} (ETA: ${formatEta(eta)})`);
        return suggestHackingAugs(ns, eta, requiredHack);
    }
    if (!isRooted) return status(ns, 'world-daemon-root', `Hacking suficiente. Falta acesso root em ${worldDaemon}.`);
    if (nextBn && automated) {
        try { if (await destroyBitNode(ns, nextBn)) return true; }
        catch (error) { log(ns, `WARNING: Falha ao destruir o BitNode automaticamente (falta de RAM?): ${String(error)}`, true, 'warning'); }
    }
    if (alerted.has('destroy')) status(ns, 'destroy', `Pronto para destruir o BitNode. Aguardando você.`);
    const command = [...findPath(ns, worldDaemon).map((host, i) => i == 0 ? 'home' : `connect ${host}`), 'backdoor'].join('; ');
    manualStep(ns, 'destroy', `Destruir o BN${resetInfo.currentNode}`, [
        `Tudo pronto para destruir este BitNode! Use no terminal:`,
        ...(automated ? [`run ${ns.getScriptName()} --destroy`, `Ou, sem usar scripts:`] : []), command,
        `Em seguida, escolha o próximo BitNode.`]);
}

/** Buy missing programs if possible, and gain root access. Returns whether we have root access. @param {NS} ns **/
async function rootWorldDaemon(ns) {
    if (ns.hasRootAccess(worldDaemon)) return true;
    const getMissing = () => portPrograms.filter(p => !ns.fileExists(p, "home"));
    if (getMissing().length > 0)
        await automate(ns, `ns.singularity.purchaseTor() && ${JSON.stringify(getMissing())}.map(p => ns.singularity.purchaseProgram(p))`, '/Temp/buy-port-programs.txt');
    const missing = getMissing();
    if (missing.length > 0) {
        if (automated) status(ns, 'programs', `Aguardando dinheiro para comprar: ${missing.join(', ')}`);
        else manualStep(ns, 'programs', `Obter programas para abrir portas`, [`${worldDaemon} exige 5 portas abertas. Faltam: ${missing.join(', ')}`,
            `Compre o roteador TOR em uma loja de tecnologia da cidade (ex.: Alpha Enterprises, em Sector-12) e use no terminal:`, missing.map(p => `buy ${p}`).join('; ')]);
        return false;
    }
    const pid = ns.run(getFilePath('/Tasks/crack-host.js'), 1, worldDaemon);
    if (pid) await waitForProcessToComplete(ns, pid);
    return ns.hasRootAccess(worldDaemon);
}

/** Get all hosts on the way from home to the target (including both). @param {NS} ns **/
function findPath(ns, target) {
    const paths = { home: ["home"] };
    const queue = ["home"];
    for (const host of queue) {
        if (host == target) return paths[host];
        for (const next of ns.scan(host).filter(h => !paths[h])) {
            paths[next] = [...paths[host], next];
            queue.push(next);
        }
    }
    throw new Error(`No path to ${target}`);
}

/** Destroy the BitNode, if possible. Returns whether we did.
 * @param {NS} ns
 * @param {number} nextBn - The BitNode to enter next, or 0 to open the page where the player can choose **/
async function destroyBitNode(ns, nextBn) {
    const fail = reason => { log(ns, `ERROR: Não é possível destruir o BN${resetInfo.currentNode}: ${reason}`, true, 'error'); return false; }
    if (!automated) return fail(`requer SF4. Faça manualmente o backdoor em ${worldDaemon}.`);
    if (!resetInfo.ownedAugs.has(redPill)) return fail(`${redPill} não está instalada.`);
    const [hackLevel, requiredHack] = await getNsDataThroughFile(ns,
        `[ns.getPlayer().skills.hacking, ns.getServerRequiredHackingLevel("${worldDaemon}")]`, '/Temp/world-daemon-status.txt');
    if (hackLevel < requiredHack) return fail(`hacking ${hackLevel} / ${requiredHack}.`);
    if (!ns.hasRootAccess(worldDaemon)) return fail(`sem acesso root em ${worldDaemon}.`);
    log(ns, `SUCCESS: Destruindo o BN${resetInfo.currentNode}!`, true, 'success');
    await runCommand(ns, `ns.singularity.destroyW0r1dD43m0n(${nextBn ? `${nextBn}, "${getFilePath('daemon.js')}"` : ''})`, '/Temp/destroy-bitnode.js');
    return true;
}
