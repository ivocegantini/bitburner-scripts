import { log, disableLogs, getFilePath, getNsDataThroughFile, formatMoney, formatNumberShort, corporationStateFile } from './helpers.js'

/**
 * corporation.js - Creates and manages a corporation from start to finish.
 * Normally launched by `daemon.js --corporation`, but can also be run on its own.
 *
 * Every ns.corporation function costs 10 or 20 GB, so (almost) none are referenced directly in this script. They are instead
 * batched into temporary scripts which run one at a time, so we never need more than ~22 GB on top of this script's own cost.
 *
 * The APIs which control offices and warehouses are free in BN3 or with SF3.3, in which case everything is automatic. Otherwise,
 * they must be bought with corporation funds, and some steps must be done by hand until then. These are described in this script's
 * log, and can be confirmed either with the button in the log, or by running: `run corporation.js --confirm`
 */

const argsSchema = [
    ['name', 'Corp'], // Name of the corporation, if we have to create it
    ['dividend-rate', 0.1], // Minimum fraction of profits paid as dividends once public (0 to 1). The rest is reinvested.
    ['max-dividend-rate', 0.5], // Can pay up to this much while we aren't earning --target-income
    ['target-income', 1e6], // Increase dividends as needed to earn this much money per second
    ['no-bribes', false], // Don't use corporation funds to bribe factions into giving us enough favor to accept donations
    ['confirm', false], // Confirms that the pending manual step was done (for the instance already running), then exits.
];

const cities = ["Sector-12", "Aevum", "Chongqing", "New Tokyo", "Ishima", "Volhaven"];
const mainCity = cities[0]; // City where products are developed. All divisions start with an office here.
const warehouseApi = "Warehouse API", officeApi = "Office API";
const jobRnD = "Research & Development";
const boostMaterials = ["Hardware", "Robots", "AI Cores", "Real Estate"];
const foundingCost = 150e9; // Cost to found a corporation using our own money
const bribeThreshold = 100e12; // Factions don't accept bribes from corporations that are worth less than this
const bribeCostPerReputation = 1e9;
const secondsPerCycle = 10; // Production and sales are expressed "per second", but are processed once every (10 second) market cycle

// Industries we want, in order. "cash" is how much we want to have before starting one (which leaves enough to get it running)
const divisionPlan = [
    { industry: "Agriculture", cash: 0 },
    { industry: "Chemical", cash: 170e9 },
    { industry: "Tobacco", cash: 200e9 },
    { industry: "Pharmaceutical", cash: 320e9 },
    { industry: "Healthcare", cash: 900e9 },
];
// Accept an investment as soon as it reaches this amount (by round), or else once offers have stopped improving
const investmentGoals = [400e9, 5e12, 500e12, 50e15];
const maxStagnantCycles = 30; // Number of market cycles (~5 minutes) without a better offer before we consider that they stopped improving
const minAdverts = 2; // Every division immediately gets this many
const offerImprovement = 1.05; // An offer must be better than the best one seen by this much to count as an improvement

// How much we are willing to spend on each upgrade, relative to others
const upgradeWeights = {
    "Smart Factories": 1, "Smart Storage": 0.7, "ABC SalesBots": 0.7, "Project Insight": 0.3, "Wilson Analytics": 1,
    "Nuoptimal Nootropic Injector Implants": 0.4, "Speech Processor Implants": 0.5, "Neural Accelerators": 0.5, "FocusWires": 0.5,
};
const upgradeCostGrowth = { "ABC SalesBots": 1.07, "Project Insight": 1.07, "Wilson Analytics": 2 }; // All others are 1.06
// In order of priority. Market-TA.I and II aren't here because manageSales already finds the best prices without them.
const researchOrder = ["Hi-Tech R&D Laboratory", "uPgrade: Fulcrum", "uPgrade: Capacity.I", "Self-Correcting Assemblers", "uPgrade: Capacity.II",
    "Drones", "Drones - Assembly", "Drones - Transport", "Automatic Drug Administration", "Go-Juice", "CPH4 Injections",
    "Overclock", "Sti.mu", "AutoBrew", "AutoPartyManager"];
const researchForProductsOnly = ["uPgrade: Fulcrum", "uPgrade: Capacity.I", "uPgrade: Capacity.II"];

let options, priceSteps, industryData, materialData, bestOffer, stagnantCycles, lastStatus, fullyResearched, unbribable;

export function autocomplete(data, args) {
    data.flags(argsSchema);
    return [];
}

/** @param {NS} ns **/
export async function main(ns) {
    options = ns.flags(argsSchema);
    if (options.confirm) return confirmPendingStep(ns);
    disableLogs(ns, ['sleep', 'asleep', 'run', 'isRunning', 'getServerMoneyAvailable']);
    for (const option of ['dividend-rate', 'max-dividend-rate'])
        if (!(options[option] >= 0 && options[option] <= 1))
            return log(ns, `ERROR: --${option} must be between 0 and 1 (got ${options[option]}).`, true, 'error');
    priceSteps = {}, industryData = {}, materialData = {}, bestOffer = 0, stagnantCycles = 0, lastStatus = "", fullyResearched = new Set(), unbribable = new Set();

    if (!await ensureCorporationExists(ns)) return;
    saveSteps(ns, readSteps(ns)); // Lets daemon.js know that it should start this script again after a reset
    while (true) {
        try {
            if (await hasApis(ns)) await manageCorporation(ns);
            else await bootstrapWithoutApis(ns);
        } catch (error) { // Most likely not enough free RAM to run a temporary script. Keep trying.
            log(ns, `WARNING: corporation.js: ${String(error)}\nTrying again in 30 seconds...`, false, 'warning');
            await ns.sleep(30000);
        }
        await waitForNextCycle(ns);
    }
}

// --- API HELPERS ---

/** Calls a corporation function once per list of arguments, all in the same temporary script.
 * @param {NS} ns
 * @returns {Promise<{value: any, error: string}[]>} The result of each call, in order */
async function callAll(ns, functionName, argLists) {
    if (argLists.length == 0) return [];
    const command = `JSON.parse(ns.args[0]).map(a => { try { return { value: ns.corporation.${functionName}(...a) }; } ` +
        `catch (e) { return { error: String(e) }; } })`;
    return await getNsDataThroughFile(ns, command, `/Temp/corporation-${functionName}.txt`, [JSON.stringify(argLists)]);
}

/** Get information for each list of arguments. Any failure is fatal, because we should only ask about things that exist. */
async function readAll(ns, functionName, argLists) {
    const results = await callAll(ns, functionName, argLists);
    const failure = results.find(r => r.error);
    if (failure) throw new Error(`${functionName} failed: ${failure.error}`);
    return results.map(r => r.value);
}
const readOne = async (ns, functionName, ...args) => (await readAll(ns, functionName, [args]))[0];

/** Perform an action for each list of arguments. Failures are only logged (e.g. we ran out of funds), since we will try again next cycle.
 * @returns {Promise<number>} The number of successful calls */
async function doAll(ns, functionName, argLists) {
    const results = await callAll(ns, functionName, argLists);
    const failures = results.filter(r => r.error);
    if (failures.length > 0)
        ns.print(`WARNING: ${failures.length}/${results.length} calls to ${functionName} failed. First error: ${failures[0].error}`);
    return results.length - failures.length;
}
const doOne = async (ns, functionName, ...args) => (await doAll(ns, functionName, [args])) == 1;

const hasApis = async (ns) => (await readAll(ns, "hasUnlock", [[warehouseApi], [officeApi]])).every(owned => owned);

/** Wait for the start of the next market cycle, at which point the results of the previous one are known. **/
async function waitForNextCycle(ns) {
    while (await ns.corporation.nextUpdate() != "START");
}

// --- STARTUP ---

/** @param {NS} ns **/
async function ensureCorporationExists(ns) {
    let announced = false;
    while (!ns.corporation.hasCorporation()) {
        const hasMoney = ns.getServerMoneyAvailable("home") >= foundingCost;
        const useSeedMoney = !hasMoney && ns.getResetInfo().currentNode == 3; // Only BN3 lets us start with money from investors
        const check = ns.corporation.canCreateCorporation(!useSeedMoney);
        if (check != "Success") {
            log(ns, `ERROR: Cannot create a corporation in this BitNode: ${check}`, true, 'error');
            return false;
        }
        if (hasMoney || useSeedMoney) {
            if (await readOne(ns, "createCorporation", options.name, !useSeedMoney))
                log(ns, `SUCCESS: Created corporation "${options.name}" ${useSeedMoney ? 'with seed money' : 'with our own money'}.`, true, 'success');
        } else if (!announced) {
            log(ns, `INFO: Waiting to have ${formatMoney(foundingCost)} to create a corporation.`, true, 'info');
            announced = true;
        }
        await ns.sleep(1000);
    }
    return true;
}

/** Without the APIs, we can only create divisions, expand to new cities, buy unlocks and upgrades, and accept investments.
 * Ask the player to do the rest, until we can afford the APIs.
 * @param {NS} ns **/
async function bootstrapWithoutApis(ns) {
    let corp = await readOne(ns, "getCorporation");
    const missingApis = [];
    for (const api of [officeApi, warehouseApi])
        if (!await readOne(ns, "hasUnlock", api)) missingApis.push(api);
    const apiCost = (await readAll(ns, "getUnlockCost", missingApis.map(api => [api]))).reduce((total, cost) => total + cost, 0);
    const offer = await readOne(ns, "getInvestmentOffer");
    const goal = apiCost + 10e9; // Leave a little for manageCorporation to work with

    const isStarted = corp.divisions.length > 0;
    // Do not take this shortcut with the initial funds, since we would then be left without the means to make a profit
    if (isStarted && corp.funds < goal && offer.funds > 0 && corp.funds + offer.funds >= goal) {
        if (await readOne(ns, "acceptInvestmentOffer"))
            log(ns, `SUCCESS: Accepted investment round ${offer.round} for ${formatMoney(offer.funds)}.`, true, 'success');
        corp = await readOne(ns, "getCorporation");
    }
    if (isStarted && corp.funds >= goal) {
        await doAll(ns, "purchaseUnlock", missingApis.map(api => [api]));
        return log(ns, `SUCCESS: Bought the corporation APIs. Everything is automatic from now on.`, true, 'success');
    }

    // Smart Supply must come before the warehouses, since it is then enabled by default in all of them
    if (!await readOne(ns, "hasUnlock", "Smart Supply") && !await doOne(ns, "purchaseUnlock", "Smart Supply")) return;
    if (!isStarted && !await doOne(ns, "expandIndustry", "Agriculture", "Agriculture")) return;
    const division = await readOne(ns, "getDivision", corp.divisions[0] ?? "Agriculture");
    await doAll(ns, "expandCity", cities.filter(c => !division.cities.includes(c)).map(c => [division.name, c]));

    const where = `Na aba "${division.name}" da corporação (City > Corporation), em CADA uma das 6 cidades`;
    await manualStep(ns, "warehouses", "Comprar os armazéns", [
        `${where}:`,
        `  1. Clique em "Purchase Warehouse" ($5b). Sector-12 já tem um.`,
        `  2. Em "Configure Smart Supply", confira que "Enable Smart Supply" está ligado.`]);
    await manualStep(ns, "employees", "Contratar funcionários", [
        `${where}:`,
        `  1. Clique em "Hire Employee" 3 vezes.`,
        `  2. Atribua 1 funcionário a Operations, 1 a Engineer e 1 a Business.`]);
    await manualStep(ns, "sell", "Vender a produção", [
        `${where}, no armazém:`,
        `  1. Em "Plants", clique em "Sell" e use quantidade MAX e preço MP.`,
        `  2. Faça o mesmo em "Food".`]);
    await manualStep(ns, "adverts", "Fazer propaganda", [
        `Na aba "${division.name}" da corporação (City > Corporation):`,
        `  1. Clique em "Hire AdVert" 2 vezes (~$2.1b). Sem propaganda, quase nada é vendido.`]);
    await manualStep(ns, "boost", "Aumentar a produção", [
        `${where}, no armazém:`,
        `  1. Clique 2 vezes em "Upgrade Warehouse Size" (~$2.2b no total).`,
        `  2. Em "Real Estate", clique em "Buy" e faça um "Bulk Purchase" de 40000 (~$3.2b).`,
        `Se faltar dinheiro, faça nas cidades que der e confirme mesmo assim.`]);

    printStatus(ns, `Aguardando dinheiro para comprar as APIs (${formatMoney(goal)}). Fundos: ${formatMoney(corp.funds)}  ` +
        `Lucro: ${formatMoney(corp.revenue - corp.expenses)}/s  Oferta de investimento: ${formatMoney(offer.funds)}`);
    if (division.lastCycleRevenue <= 0)
        ns.print(`WARNING: A divisão ainda não tem receita. Se isso continuar, revise os passos manuais: funcionários, Smart Supply e vendas.`);
}

// --- MANUAL STEPS ---

/** @param {NS} ns
 * Get the manual steps done and pending, and factions bribed by the current corporation (forgotten when entering a new BitNode) **/
function readSteps(ns) {
    const resetId = ns.getResetInfo().lastNodeReset;
    try {
        const steps = JSON.parse(ns.read(getFilePath(corporationStateFile)));
        if (steps.resetId === resetId) return steps;
    } catch { /* No steps have been saved yet */ }
    return { resetId, done: [], pending: null, bribed: [] };
}
const saveSteps = (ns, steps) => ns.write(getFilePath(corporationStateFile), JSON.stringify(steps), "w");

/** @param {NS} ns
 * Used by --confirm to tell the running instance of this script that the pending step was done **/
function confirmPendingStep(ns) {
    const steps = readSteps(ns);
    if (!steps.pending) return log(ns, `INFO: Nenhum passo manual da corporação está pendente.`, true);
    log(ns, `SUCCESS: Passo manual confirmado: ${steps.pending}`, true, 'success');
    steps.done.push(steps.pending);
    steps.pending = null;
    saveSteps(ns, steps);
}

/** Show instructions in the log and wait until the player confirms that they were followed. Returns immediately if they already did.
 * @param {NS} ns **/
async function manualStep(ns, id, title, instructions) {
    if (readSteps(ns).done.includes(id)) return;
    saveSteps(ns, { ...readSteps(ns), pending: id });
    let clicked = false; // The button may only set a variable, since ns functions can't be called from outside of the script's main thread
    const command = `run ${ns.getScriptName()} --confirm`;
    const showInstructions = () => {
        ns.print([``, `===== PASSO MANUAL: ${title} =====`, ...instructions, ``,
            `Quando terminar, clique no botão abaixo ou use no terminal: ${command}`].join('\n'));
        ns.printRaw(React.createElement("button", { onClick: () => clicked = true, style: { padding: "4px 12px", cursor: "pointer" } }, "✔ Feito"));
    };
    showInstructions();
    try { ns.ui.openTail(); } catch { /* The instructions can still be found in the log */ }
    log(ns, `INFO: A corporação precisa de um passo manual: ${title}. Veja o log de ${ns.getScriptName()}.`, true, 'info');
    while (!readSteps(ns).done.includes(id)) {
        if (clicked) confirmPendingStep(ns);
        else await ns.sleep(500);
    }
}

// --- MAIN MANAGEMENT ROUTINE ---

/** Do everything that needs to be done in one market cycle
 * @param {NS} ns **/
async function manageCorporation(ns) {
    if (!await readOne(ns, "hasUnlock", "Smart Supply")) await doOne(ns, "purchaseUnlock", "Smart Supply");
    const isComplete = await expand(ns);
    const divisions = await getDivisions(ns);
    if (divisions.length == 0) return;
    // Next to nothing sells without any advertising, so this comes before everything else
    await doAll(ns, "hireAdVert", divisions.flatMap(d => Array(Math.max(0, minAdverts - d.numAdVerts)).fill([d.name])));
    await manageOffices(ns, divisions);
    await manageWarehouses(ns, divisions);
    await manageExports(ns, divisions);
    await manageSales(ns, divisions);
    await manageResearch(ns, divisions);
    await manageInvestors(ns);
    if (!options['no-bribes']) await bribeFactions(ns);
    if (isComplete) { // Don't spend on anything else until all of our divisions are in every city
        await manageProducts(ns, divisions);
        await buyUpgrades(ns, divisions);
    }
    const corp = await readOne(ns, "getCorporation");
    printStatus(ns, `Funds: ${formatMoney(corp.funds)}  Profit: ${formatMoney(corp.revenue - corp.expenses)}/s  ` + (corp.public ?
        `Dividends: ${formatMoney(corp.dividendEarnings)}/s` : `Best investment offer: ${formatMoney(bestOffer)}`) +
        `  Divisions: ${divisions.map(d => d.name).join(", ")}`);
}

function printStatus(ns, status) {
    if (status != lastStatus) ns.print(status);
    lastStatus = status;
}

/** Create any missing division, office and warehouse.
 * @param {NS} ns
 * @returns {Promise<boolean>} False if there are still some offices or warehouses missing */
async function expand(ns) {
    const corp = await readOne(ns, "getCorporation");
    let divisions = await readAll(ns, "getDivision", corp.divisions.map(d => [d]));
    const isMissingCities = divisions.some(d => d.cities.length < cities.length);
    const next = divisionPlan.find(plan => !divisions.some(d => d.industry == plan.industry));
    if (next && !isMissingCities && corp.funds >= next.cash && !corp.divisions.includes(next.industry)) {
        if (await doOne(ns, "expandIndustry", next.industry, next.industry)) {
            log(ns, `SUCCESS: Created the ${next.industry} division.`, true, 'success');
            divisions.push(await readOne(ns, "getDivision", next.industry));
        }
    }
    // One city at a time, so that when funds are low we get complete cities rather than offices without a warehouse
    let isComplete = true;
    for (const division of divisions) {
        const owned = await readAll(ns, "hasWarehouse", cities.map(city => [division.name, city]));
        for (const city of cities.filter((_, i) => !owned[i])) {
            if (!division.cities.includes(city) && !await doOne(ns, "expandCity", division.name, city)) return false;
            await doOne(ns, "purchaseWarehouse", division.name, city);
            isComplete = await readOne(ns, "hasWarehouse", division.name, city) && isComplete;
        }
    }
    return isComplete;
}

/** Get everything we need to know about each division.
 * @param {NS} ns **/
async function getDivisions(ns) {
    const corp = await readOne(ns, "getCorporation");
    const divisions = await readAll(ns, "getDivision", corp.divisions.map(d => [d]));
    for (const industry of new Set(divisions.map(d => d.industry)))
        industryData[industry] ??= await readOne(ns, "getIndustryData", industry);
    const places = divisions.flatMap(d => d.cities.map(city => ({ division: d, city, key: [d.name, city] })));
    const keys = places.map(p => p.key);
    const offices = await readAll(ns, "getOffice", keys);
    const isStocked = await readAll(ns, "hasWarehouse", keys);
    const stocked = places.filter((_, i) => isStocked[i]);
    const warehouses = await readAll(ns, "getWarehouse", stocked.map(p => p.key));
    for (const d of divisions) {
        const { requiredMaterials, producedMaterials } = industryData[d.industry];
        Object.assign(d, { inputs: requiredMaterials, outputs: producedMaterials ?? [], offices: {}, warehouses: {} });
    }
    places.forEach((p, i) => p.division.offices[p.city] = offices[i]);
    stocked.forEach((p, i) => p.division.warehouses[p.city] = { ...warehouses[i], materials: {}, products: {} });
    const materials = stocked.flatMap(p => [...new Set([...Object.keys(p.division.inputs), ...p.division.outputs, ...boostMaterials])]
        .map(material => ({ ...p, material })));
    for (const material of new Set(materials.map(m => m.material)))
        materialData[material] ??= await readOne(ns, "getMaterialData", material);
    (await readAll(ns, "getMaterial", materials.map(m => [...m.key, m.material])))
        .forEach((info, i) => materials[i].division.warehouses[materials[i].city].materials[materials[i].material] = info);
    const products = stocked.flatMap(p => p.division.products.map(product => ({ ...p, product })));
    (await readAll(ns, "getProduct", products.map(p => [...p.key, p.product])))
        .forEach((info, i) => products[i].division.warehouses[products[i].city].products[products[i].product] = info);
    return divisions;
}

/** Fill all offices, assign jobs, and keep employees happy.
 * @param {NS} ns **/
async function manageOffices(ns, divisions) {
    const hires = [], clears = [], assignments = [], teas = [], parties = [];
    for (const division of divisions)
        for (const [city, office] of Object.entries(division.offices)) {
            for (let i = office.numEmployees; i < office.size; i++)
                hires.push([division.name, city, "Unassigned"]);
            const jobs = getJobs(office.size, division.makesProducts, city == mainCity, fullyResearched.has(division.name));
            if (Object.entries(jobs).some(([job, count]) => office.employeeJobs[job] != count)) {
                // Free up everyone before assigning anyone, because we can only assign employees who don't have a job
                clears.push(...Object.keys({ ...jobs, Intern: 0 }).map(job => [division.name, city, job, 0]));
                assignments.push(...Object.entries(jobs).map(([job, count]) => [division.name, city, job, count]));
            }
            if (office.avgEnergy < office.maxEnergy - 2) teas.push([division.name, city]);
            if (office.avgMorale < office.maxMorale - 2) parties.push([division.name, city, 500e3]);
        }
    await doAll(ns, "hireEmployee", hires);
    await doAll(ns, "setJobAssignment", clears.concat(assignments));
    await doAll(ns, "buyTea", teas);
    await doAll(ns, "throwParty", parties);
}

/** Decide how many employees should have each job in an office of the specified size **/
function getJobs(size, makesProducts, isMainCity, isFullyResearched) {
    const ratios = !makesProducts ? { Operations: 0.25, Engineer: 0.25, Business: 0.15, Management: 0.15, [jobRnD]: 0.2 } :
        isMainCity ? { Operations: 0.25, Engineer: 0.35, Business: 0.15, Management: 0.25, [jobRnD]: 0 } :
            { Operations: 0.2, Engineer: 0.15, Business: 0.2, Management: 0.15, [jobRnD]: 0.3 };
    if (isFullyResearched) ratios[jobRnD] = 0; // The others will take their place
    const names = Object.keys(ratios);
    const jobs = Object.fromEntries(names.map(name => [name, 0]));
    for (let i = 0; i < size; i++) { // Always give the job to whoever is the furthest behind, starting with one of each
        const missing = names.find(name => ratios[name] > 0 && jobs[name] == 0);
        jobs[missing ?? names.reduce((a, b) => ratios[b] * (i + 1) - jobs[b] > ratios[a] * (i + 1) - jobs[a] ? b : a)]++;
    }
    return jobs;
}

/** Warehouse space needed for everything that is moved in and out in one market cycle **/
function getSpaceForProduction(division, warehouse) {
    const spacePerProduct = Object.entries(division.inputs).reduce((total, [name, amount]) => total + amount * materialData[name].size, 0);
    const inputs = Object.keys(division.inputs).reduce((total, name) =>
        total + Math.abs(warehouse.materials[name].productionAmount) * materialData[name].size, 0);
    const outputs = division.outputs.reduce((total, name) => total + warehouse.materials[name].productionAmount * materialData[name].size, 0) +
        Object.values(warehouse.products).reduce((total, product) => total + product.productionAmount * spacePerProduct, 0);
    return 1.5 * secondsPerCycle * Math.max(inputs, outputs);
}

/** Determine the best quantity of each of the materials that boost production, given the space they can use.
 * Production is multiplied by the product of (1 + 0.002 * quantity) ^ factor, which can be maximized using Lagrange multipliers. **/
function getBestBoosts(industry, space) {
    const { hardwareFactor, robotFactor, aiCoreFactor, realEstateFactor } = industryData[industry];
    let candidates = [["Hardware", hardwareFactor], ["Robots", robotFactor], ["AI Cores", aiCoreFactor], ["Real Estate", realEstateFactor]]
        .map(([name, factor]) => ({ name, factor: factor ?? 0, size: materialData[name].size }))
        .filter(c => c.factor > 0 && !(c.name in industryData[industry].requiredMaterials)); // These would be used up by production
    while (candidates.length > 0) {
        const totalFactor = candidates.reduce((total, c) => total + c.factor, 0);
        const totalSize = candidates.reduce((total, c) => total + c.size, 0);
        candidates.forEach(c => c.amount = (space + 500 * totalSize) * c.factor / totalFactor / c.size - 500);
        if (candidates.every(c => c.amount >= 0)) break;
        candidates = candidates.filter(c => c.amount >= 0); // Those which aren't worth using yet should be ignored
    }
    return candidates;
}

/** Turn on smart supply and buy materials that boost production.
 * @param {NS} ns **/
async function manageWarehouses(ns, divisions) {
    let funds = (await readOne(ns, "getCorporation")).funds * 0.5; // Never spend everything on this
    const purchases = [], toEnable = [];
    for (const division of divisions)
        for (const [city, warehouse] of Object.entries(division.warehouses)) {
            if (!warehouse.smartSupplyEnabled) toEnable.push([division.name, city, true]);
            const space = Math.max(0.3 * warehouse.size, Math.min(0.75 * warehouse.size, warehouse.size - getSpaceForProduction(division, warehouse)));
            let freeSpace = warehouse.size - warehouse.sizeUsed;
            const missing = getBestBoosts(division.industry, space).map(c => ({ ...c, missing: c.amount - warehouse.materials[c.name].stored }))
                .filter(c => c.missing > 0);
            for (const { name, size, missing: wanted } of missing) {
                const price = warehouse.materials[name].marketPrice;
                const amount = Math.floor(Math.min(wanted, 0.9 * freeSpace / size, funds / price));
                if (amount < 0.01 * wanted || amount < 1) continue;
                purchases.push([division.name, city, name, amount]);
                freeSpace -= amount * size;
                funds -= amount * price;
            }
        }
    if (toEnable.length > 0 && await readOne(ns, "hasUnlock", "Smart Supply")) await doAll(ns, "setSmartSupply", toEnable);
    await doAll(ns, "bulkPurchase", purchases);
}

/** Send materials from the divisions which produce them to those which need them. This is mostly to benefit from their higher quality.
 * @param {NS} ns **/
async function manageExports(ns, divisions) {
    const routes = [];
    for (const source of divisions)
        for (const target of divisions.filter(d => d != source))
            for (const material of source.outputs.filter(m => m in target.inputs))
                for (const city of cities.filter(c => source.warehouses[c] && target.warehouses[c]))
                    if (!source.warehouses[city].materials[material].exports.some(e => e.division == target.name && e.city == city))
                        // Send what they use, less what they have in stock. (Consumption is a negative production, hence the change of sign)
                        routes.push([source.name, city, target.name, city, material, "(IPROD+IINV/10)*(-1)"]);
    if (routes.length == 0) return;
    if (!await readOne(ns, "hasUnlock", "Export")) {
        const cost = await readOne(ns, "getUnlockCost", "Export");
        if ((await readOne(ns, "getCorporation")).funds < 2 * cost || !await doOne(ns, "purchaseUnlock", "Export")) return;
    }
    await doAll(ns, "exportMaterial", routes);
}

/** Set the price of everything we sell to the highest one at which we can sell all of our stock.
 * @param {NS} ns **/
async function manageSales(ns, divisions) {
    const materials = [], products = [];
    for (const division of divisions)
        for (const [city, warehouse] of Object.entries(division.warehouses)) {
            const isFull = warehouse.sizeUsed > 0.95 * warehouse.size;
            for (const name of division.outputs) {
                const info = warehouse.materials[name];
                const minMarkup = info.quality / materialData[name].baseMarkup; // Charging less than this doesn't increase sales
                materials.push([division.name, city, name, "MAX", chooseSellPrice([division.name, city, name], info, info.marketPrice, minMarkup, isFull)]);
            }
            for (const [name, info] of Object.entries(warehouse.products).filter(([_, p]) => p.developmentProgress >= 100))
                products.push([division.name, city, name, "MAX", chooseSellPrice([division.name, city, name], info, info.productionCost, 0, isFull), false]);
        }
    await doAll(ns, "sellMaterial", materials);
    await doAll(ns, "sellProduct", products);
}

/** Sales are proportional to 1 / markup^2, so we can compute the ideal markup from how much sold at the current one.
 * If everything sold, then all we know is that the markup should be higher, so increase it (in smaller and smaller steps) **/
function chooseSellPrice(key, info, basePrice, minMarkup, isFull) {
    const markup = Number(/^MP\+(.+)$/.exec(info.desiredSellPrice)?.[1] ?? 0);
    const available = info.actualSellAmount + info.stored / secondsPerCycle;
    if (!markup) return `MP+${Math.max(minMarkup, 0.05 * basePrice, 1).toFixed(3)}`;
    if (available <= 0) return info.desiredSellPrice; // Nothing to sell, so there's nothing to learn
    const stepKey = key.join("|");
    let newMarkup;
    if (info.actualSellAmount > 0.99 * available) {
        newMarkup = markup * (priceSteps[stepKey] ??= 1.5);
        priceSteps[stepKey] = Math.min(1.5, priceSteps[stepKey] * 1.1);
    } else {
        newMarkup = markup * Math.max(0.3, Math.sqrt(info.actualSellAmount / available));
        priceSteps[stepKey] = 1.02;
        if (minMarkup > 0 && newMarkup < minMarkup && isFull) return "MP*0.5"; // Overproducing: Sell it off, or it would block production
    }
    return `MP+${Math.max(minMarkup, newMarkup, 0.001).toFixed(3)}`;
}

/** Always have a new product in development in each division that makes them, replacing the worst one when at the limit.
 * @param {NS} ns **/
async function manageProducts(ns, divisions) {
    for (const division of divisions.filter(d => d.makesProducts && d.offices[mainCity])) {
        const products = Object.values(division.warehouses[mainCity].products);
        if (products.some(p => p.developmentProgress < 100)) continue;
        const { funds } = await readOne(ns, "getCorporation");
        if (funds <= 0) continue;
        if (products.length >= division.maxProducts) {
            const worst = products.reduce((a, b) => b.rating < a.rating ? b : a);
            await doOne(ns, "discontinueProduct", division.name, worst.name);
        }
        const nextNumber = 1 + Math.max(0, ...products.map(p => Number(/-(\d+)$/.exec(p.name)?.[1] ?? 0)));
        const investment = 0.01 * funds;
        const name = `${division.name}-${nextNumber}`;
        if (await doOne(ns, "makeProduct", division.name, mainCity, name, investment, investment))
            log(ns, `INFO: Started developing the product ${name}.`);
    }
}

/** @param {NS} ns **/
async function manageResearch(ns, divisions) {
    for (const division of divisions) {
        if (division.researchPoints < 5000 || fullyResearched.has(division.name)) continue; // Can't afford anything, or nothing left
        const available = researchOrder.filter(r => division.makesProducts || !researchForProductsOnly.includes(r));
        const owned = await readAll(ns, "hasResearched", available.map(r => [division.name, r]));
        const next = available.find((_, i) => !owned[i]);
        if (!next) fullyResearched.add(division.name);
        // Unspent research points increase the quality of what we make, so never use up most of them at once
        if (next && division.researchPoints >= 2 * await readOne(ns, "getResearchCost", division.name, next) &&
            await doOne(ns, "research", division.name, next))
            log(ns, `SUCCESS: ${division.name} researched ${next}.`, false, 'success');
    }
}

/** Accept investments, then go public once there are no more of them, and pay dividends from there on.
 * @param {NS} ns **/
async function manageInvestors(ns) {
    const corp = await readOne(ns, "getCorporation");
    if (corp.public) {
        const dividendRate = getDividendRate(corp);
        if (Math.abs(corp.dividendRate - dividendRate) > 0.01 * dividendRate) await doOne(ns, "issueDividends", dividendRate);
        // These increase the share of dividends that we get to keep
        for (const unlock of ["Shady Accounting", "Government Partnership"])
            if (corp.funds > 2 * await readOne(ns, "getUnlockCost", unlock) && !await readOne(ns, "hasUnlock", unlock))
                await doOne(ns, "purchaseUnlock", unlock);
        return;
    }
    const offer = await readOne(ns, "getInvestmentOffer");
    if (offer.round > investmentGoals.length) { // No more investment rounds. (Don't rely on funds, which are also 0 in our first cycle)
        if (await doOne(ns, "goPublic", 0)) // No need to give up any more shares: going public is only needed to receive dividends
            log(ns, `SUCCESS: The corporation is now public. From now on, it will pay us dividends.`, true, 'success');
        return;
    }
    if (offer.funds > bestOffer * offerImprovement) {
        bestOffer = offer.funds;
        stagnantCycles = 0;
    } else stagnantCycles++;
    const isProfitable = corp.revenue > corp.expenses;
    if (isProfitable && (offer.funds >= investmentGoals[offer.round - 1] || stagnantCycles >= maxStagnantCycles) &&
        await readOne(ns, "acceptInvestmentOffer")) {
        log(ns, `SUCCESS: Accepted investment round ${offer.round} for ${formatMoney(offer.funds)}.`, true, 'success');
        bestOffer = stagnantCycles = 0;
    }
}

/** Dividends are reduced by an exponent (the tribute), so to multiply what we get by X, we must multiply the rate by X ^ (1 / exponent) **/
function getDividendRate(corp) {
    const minRate = options['dividend-rate'], maxRate = Math.max(minRate, options['max-dividend-rate']);
    if (!(corp.dividendEarnings > 0)) return corp.dividendRate || minRate; // We can't tell what we would earn without any profit
    const needed = corp.dividendRate * (options['target-income'] / corp.dividendEarnings) ** (1 / (1 - corp.tributeModifier));
    return Math.max(minRate, Math.min(maxRate, needed));
}

/** Bribe each of our factions once, with just enough for the favor we'll have after the next reset to let us donate money to it.
 * @param {NS} ns **/
async function bribeFactions(ns) {
    const corp = await readOne(ns, "getCorporation");
    if (corp.valuation < bribeThreshold) return;
    const bribed = readSteps(ns).bribed;
    const reputation = 25000 * (1.02 ** ns.getFavorToDonate() - 1); // Reputation that gets converted to this much favor
    const cost = reputation * bribeCostPerReputation;
    let funds = corp.funds;
    for (const faction of ns.getPlayer().factions.filter(f => !bribed.includes(f) && !unbribable.has(f))) {
        if (cost > 0.1 * funds) return; // Growing is more important
        if (await readOne(ns, "bribe", faction, cost)) {
            funds -= cost;
            bribed.push(faction);
            saveSteps(ns, { ...readSteps(ns), bribed });
            log(ns, `SUCCESS: Bribed ${faction} for ${formatNumberShort(reputation)} reputation (${formatMoney(cost)} of corporation funds).`, true, 'success');
        } else unbribable.add(faction); // Some factions (e.g. those which don't offer any work) don't accept bribes
    }
}

/** Spend our remaining funds on whichever upgrades are the cheapest relative to their importance.
 * @param {NS} ns **/
async function buyUpgrades(ns, divisions) {
    const corp = await readOne(ns, "getCorporation");
    const upgrades = []; // Functions which let us buy several levels at once take the quantity as their last argument
    const add = (weight, growth, costFunction, buyFunction, args, step = 1, takesQuantity = true) =>
        upgrades.push({ weight, growth, costFunction, buyFunction, args, step, takesQuantity, bought: 0 });
    const { round } = corp.public ? { round: 5 } : await readOne(ns, "getInvestmentOffer");
    const isStarting = round == 1; // With our initial funds, more storage (for materials that boost production) is all that's worth buying
    const hasProducts = divisions.some(d => d.makesProducts);
    for (const [name, weight] of Object.entries(upgradeWeights).filter(([name]) => !isStarting || name == "Smart Storage"))
        if (name != "Wilson Analytics" || hasProducts) // This only makes future advertising better, which matters mostly for products
            add(weight, upgradeCostGrowth[name] ?? 1.06, "getUpgradeLevelCost", "levelUpgrade", [name], 1, false);
    for (const d of divisions) {
        for (const [city, warehouse] of Object.entries(d.warehouses)) {
            const isTight = getSpaceForProduction(d, warehouse) > 0.4 * warehouse.size;
            add(isTight ? 2 : d.makesProducts ? 1 : 0.5, 1.07, "getUpgradeWarehouseCost", "upgradeWarehouse", [d.name, city]);
        }
        if (isStarting) continue;
        add(d.makesProducts ? 2 : 0.2, 1.06, "getHireAdVertCost", "hireAdVert", [d.name], 1, false);
        for (const city in d.offices)
            add(d.makesProducts ? (city == mainCity ? 6 : 3) : 1.5, 1.09, "getOfficeSizeUpgradeCost", "upgradeOfficeSize", [d.name, city], 3);
    }
    for (const costFunction of new Set(upgrades.map(u => u.costFunction))) {
        const group = upgrades.filter(u => u.costFunction == costFunction);
        const costs = await readAll(ns, costFunction, group.map(u => u.takesQuantity ? [...u.args, u.step] : u.args));
        group.forEach((u, i) => u.cost = costs[i]);
    }
    // Save up for the next division if there is one (but only once we have investors, since we'd otherwise never grow enough to get there)
    const next = divisionPlan.find(plan => !divisions.some(d => d.industry == plan.industry));
    let budget = 0.8 * corp.funds - (next && round > 1 ? next.cash : 0);
    for (let i = 0; i < 1000; i++) {
        const best = upgrades.reduce((a, b) => b.cost / b.weight < a.cost / a.weight ? b : a);
        if (!(best.cost <= budget)) break;
        budget -= best.cost;
        best.bought++;
        best.cost *= best.growth;
    }
    for (const buyFunction of new Set(upgrades.map(u => u.buyFunction)))
        await doAll(ns, buyFunction, upgrades.filter(u => u.buyFunction == buyFunction && u.bought > 0).flatMap(u =>
            u.takesQuantity ? [[...u.args, u.bought * u.step]] : Array(u.bought).fill(u.args)));
    const summary = upgrades.filter(u => u.bought > 0).map(u => `${u.args.join(" ")} ${u.buyFunction == "levelUpgrade" ? '' : u.buyFunction} x${formatNumberShort(u.bought * u.step, 6, 0)}`);
    if (summary.length > 0) ns.print(`INFO: Bought ${summary.join(", ")}`);
}
