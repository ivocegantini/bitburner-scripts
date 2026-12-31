import { disableLogs, log, formatDuration } from './helpers.js'

/**
 * go.js - Plays IPvGO (or just helps you play, with --suggest)
 *
 * Moves are chosen with a Monte Carlo tree search (UCT + RAVE): thousands of games are simulated from the current board, and the
 * move which led to the most wins is played. The rules (captures, suicide, repeated boards, area scoring) are all implemented here,
 * because the ns.go.analysis functions cost a lot of RAM. As a result this script only needs about 11 GB.
 *
 * With Source-File 14.2, this can also cheat by playing two moves at once (needs another 10 GB, which are only allocated in that case).
 */
const worldDaemon = "????????????";
const worldDaemonAlias = "w0r1d_d43m0n"; // Friendlier way to type the above
const factions = ["Netburners", "Slum Snakes", "The Black Hand", "Tetrads", "Daedalus", "Illuminati"];
const boardSizes = [5, 7, 9, 13];

const argsSchema = [
    ['suggest', false], // Don't play. Only highlight the best moves on the board (IPvGO tab) whenever it's our turn
    ['opponent', []], // Faction(s) to play against (can be repeated). By default, plays whichever faction is currently giving us the smallest bonus
    ['size', 9], // Board size: 5, 7, 9 or 13. Illuminati starts with a few routers, which are much harder to overcome on 5 and 7
    ['games', 0], // Stop after this many games. 0 to play forever
    ['think-time', 1000], // Max time to think about each move (milliseconds). More time means stronger moves
    ['no-cheat', false], // Don't cheat, even if we have access to it (Source-File 14.2)
    ['gentle', false], // Only use half of the think time, so that the game and other scripts are less affected. (Used by daemon.js)
    ['no-tail', false], // Don't open the log window
];

export function autocomplete(data, args) {
    data.flags(argsSchema);
    const lastFlag = args.length > 1 ? args[args.length - 2] : null;
    if (lastFlag == "--opponent") return [...factions, worldDaemonAlias].map(f => f.includes(' ') ? `"${f}"` : f);
    if (lastFlag == "--size") return boardSizes.map(String);
    return [];
}

/** @param {NS} ns **/
export async function main(ns) {
    const options = ns.flags(argsSchema);
    disableLogs(ns, ['sleep', 'asleep', 'go.makeMove', 'go.passTurn', 'go.resetBoardState']);
    const opponents = options.opponent.map(o => o == worldDaemonAlias ? worldDaemon : o);
    const invalid = opponents.find(o => o != worldDaemon && !factions.includes(o));
    if (invalid !== undefined)
        return log(ns, `ERROR: Oponente inválido: "${invalid}". Opções: ${[...factions, worldDaemonAlias].join(', ')}`, true, 'error');
    if (!boardSizes.includes(options.size))
        return log(ns, `ERROR: --size deve ser ${boardSizes.join(', ')} (recebido: ${options.size}).`, true, 'error');
    if (!options['no-tail']) ns.ui.openTail();
    if (options.suggest) {
        ns.atExit(() => ns.go.analysis.clearAllPointHighlights());
        return await suggestMoves(ns, options);
    }
    await playGames(ns, options, opponents);
}

/** Play games until we've completed the requested number of them
 * @param {NS} ns **/
async function playGames(ns, options, opponents) {
    let played = 0, wins = 0, inGame = false, startTime = Date.now();
    const mayCheat = !options['no-cheat'] && hasCheatAccess(ns);
    let cheatsReady = mayCheat && prepareCheats(ns);
    if (mayCheat) log(ns, cheatsReady ? `INFO: Source-File 14.2 detectado: cheats ativados.` :
        `WARNING: Sem RAM livre para usar cheats (mais ${cheatRam} GB). Tentarei novamente a cada partida.`);
    while (true) {
        const state = ns.go.getGameState();
        const opponent = ns.go.getOpponent();
        if (state.currentPlayer == "None" && inGame) { // The game we were playing is over
            inGame = false;
            const stats = ns.go.analysis.getStats()[opponent];
            const won = stats?.winStreak > 0; // Don't rely on the score, because we lose if we're caught cheating
            played++, wins += won ? 1 : 0;
            log(ns, `${won ? 'SUCCESS: Vitória' : 'WARNING: Derrota'} contra ${opponent}: ${state.blackScore} x ${state.whiteScore} ` +
                `em ${formatDuration(Date.now() - startTime)}. Sequência: ${stats?.winStreak ?? 0}. ` +
                `Bônus: +${(stats?.bonusPercent ?? 0).toFixed(2)}% ${stats?.bonusDescription ?? ''}. Sessão: ${wins}/${played} vitórias.`);
        }
        if (options.games > 0 && played >= options.games) return;
        // Finish any game which was already in progress, because abandoning it would count as a loss.
        const underway = state.currentPlayer != "None" && opponent != "No AI" && (inGame || ns.go.getMoveHistory().length > 0);
        if (!underway) {
            if (mayCheat && !cheatsReady && (cheatsReady = prepareCheats(ns))) log(ns, `INFO: Cheats ativados.`);
            const next = chooseOpponent(ns, opponents);
            ns.go.resetBoardState(next, options.size);
            log(ns, `INFO: Nova partida contra ${next}.`);
            inGame = true, startTime = Date.now();
            continue;
        }
        inGame = true;
        if (state.currentPlayer != "Black") { // The opponent is still thinking
            await ns.sleep(200);
            continue;
        }
        const board = ns.go.getBoardState();
        const best = (await think(ns, board, state, options))[0];
        const cheat = cheatsReady ? await considerCheating(ns, board, state, options, best) : null;
        // In case somebody touched the board while we were thinking
        if (ns.go.getCurrentPlayer() != "Black" || ns.go.getBoardState().join() != board.join()) continue;
        if (cheat) {
            const [first, second] = cheat.moves;
            ns.print(`Cheat: ${pointName(first)} + ${pointName(second)} (chance de sucesso: ${(100 * cheat.chance).toFixed(0)}%)`);
            await getCheats(ns)[cheatMove](first.x, first.y, second.x, second.y);
            await ns.sleep(0);
            continue;
        }
        ns.print(`${best.pass ? 'Passar' : pointName(best)} (chance de vitória: ${formatChance(best)})`);
        // Both of these wait for the opponent's response
        if (best.pass) await ns.go.passTurn();
        else await ns.go.makeMove(best.x, best.y);
        await ns.sleep(0); // Guarantees that we never hog the game, even if the above return immediately
    }
}

/** Highlight the best moves each time it's our turn, and leave it up to the player to make them
 * @param {NS} ns **/
async function suggestMoves(ns, options) {
    log(ns, `INFO: Modo de sugestão. Abra a aba IPvGO: os melhores lances serão destacados no tabuleiro (1 = melhor).`);
    let lastPosition = null;
    while (true) {
        const state = ns.go.getGameState();
        const board = ns.go.getBoardState();
        const position = `${ns.go.getOpponent()}|${ns.go.getMoveHistory().length}|${state.currentPlayer}|${board.join()}`;
        if (state.currentPlayer != "Black" || position == lastPosition) {
            await ns.sleep(200);
            continue;
        }
        const moves = await think(ns, board, state, options);
        if (ns.go.getCurrentPlayer() != "Black" || ns.go.getBoardState().join() != board.join()) continue;
        lastPosition = position;
        ns.go.analysis.clearAllPointHighlights();
        const best = moves.slice(0, 3);
        if (best[0].pass) {
            log(ns, `INFO: Sugestão: passar a vez (Pass Turn).`, false, 'info');
            continue;
        }
        const colors = ["#00ff00", "#ffff00", "#ff8800"];
        // Omit moves which were hardly explored, since their odds mean nothing
        const suggestions = best.filter(m => !m.pass && m.visits >= 0.02 * best[0].visits);
        suggestions.forEach((m, i) => ns.go.analysis.highlightPoint(m.x, m.y, colors[i], String(i + 1)));
        ns.print(`Sugestões: ${suggestions.map((m, i) => `${i + 1}) ${pointName(m)} ${formatChance(m)}`).join('  ')}`);
    }
}

/** With several opponents to choose from, play the one whose bonus is the smallest, since bonuses have diminishing returns.
 * Win streaks are tracked separately for each opponent, so switching does not break them.
 * @param {NS} ns **/
function chooseOpponent(ns, opponents) {
    const stats = ns.go.analysis.getStats();
    const bonus = o => stats[o]?.bonusPercent ?? 0;
    return (opponents.length > 0 ? opponents : factions).reduce((min, o) => bonus(o) < bonus(min) ? o : min);
}

/** Search for the best moves from the current board
 * @param {NS} ns **/
async function think(ns, board, state, options) {
    const history = ns.go.getMoveHistory();
    const opponentPassed = history.length > 0 && state.previousMove == null;
    return await runSearch(ns, new GoSearch(board, history, state.komi, opponentPassed), options, options['think-time']);
}

/** Run a search without freezing the game. Returns the moves from best to worst
 * @param {NS} ns
 * @param {GoSearch} search **/
async function runSearch(ns, search, options, thinkTime) {
    const deadline = Date.now() + thinkTime;
    while (Date.now() < deadline && !search.isDecided()) {
        search.searchFor(Math.min(options.gentle ? 10 : 20, deadline - Date.now()));
        await ns.sleep(options.gentle ? 10 : 1);
    }
    return search.getBestMoves();
}

// --- CHEATS ---

// These functions are not referred to by name, or else everyone would have to pay for their RAM, even without access to them.
const cheatMove = "playTwoMoves", cheatChance = "getCheatSuccessChance", cheatCount = "getCheatCount";
const cheatRam = 8 + 1 + 1; // GB needed for each of the above
const ejectionChance = 0.1; // If a cheat fails, and it's not the first one attempted this game
const minCheatGain = 0.01; // Don't take risks for less than this
/** @param {NS} ns **/
const getCheats = ns => ns.go["cheat"];

/** The cheat API requires SF14.2. While in BN14, SF14.1 is enough.
 * @param {NS} ns **/
function hasCheatAccess(ns) {
    const { currentNode, ownedSF } = ns.getResetInfo();
    const level = ownedSF.get(14) ?? 0;
    return level >= 2 || level == 1 && currentNode == 14;
}

/** Allocate the RAM needed to cheat. Returns false if there isn't enough
 * @param {NS} ns **/
function prepareCheats(ns) {
    const required = ns.ramOverride() + cheatRam;
    return ns.ramOverride(required) >= required - 0.01;
}

/** Decide whether to play two moves at once instead of the best regular move. If a cheat fails, our turn is skipped (or worse).
 * @param {NS} ns
 * @returns {Promise<{moves: {x: number, y: number}[], chance: number}|null>} **/
async function considerCheating(ns, board, state, options, best) {
    if (best.pass) return null; // There's nothing left to play
    const chance = getCheats(ns)[cheatChance]();
    const ejection = getCheats(ns)[cheatCount]() > 0 ? ejectionChance : 0;
    const expectedValue = (success, skipped) => chance * success + (1 - chance) * (1 - ejection) * skipped;
    // Skip the analysis if this wouldn't be worth it even in the best case: winning if it works, and losing nothing if it doesn't
    if (expectedValue(1, best.value) < best.value + minCheatGain) return null;
    const history = ns.go.getMoveHistory(), thinkTime = options['think-time'] / 2;
    // Find the best follow-up to our best move
    const nextBoard = playMove(board, best);
    const followUps = await runSearch(ns, new GoSearch(nextBoard, history, state.komi, false), options, thinkTime);
    const second = followUps[0];
    if (second.pass || board[second.x][second.y] != '.') return null; // Must be open already, so not one that we just captured
    if (expectedValue(second.value, best.value) < best.value + minCheatGain) return null;
    // Find out how bad it would be to skip our turn. This counts as passing, so the game ends if the opponent passes next.
    const replies = await runSearch(ns, new GoSearch(board, history, state.komi, true, WHITE), options, thinkTime);
    if (expectedValue(second.value, 1 - replies[0].value) < best.value + minCheatGain) return null;
    return { moves: [best, second], chance };
}

const formatChance = move => `${(100 * move.winRate).toFixed(0)}%`;
// Same coordinates as shown in the game's UI. (Go boards skip the letter "I")
const pointName = ({ x, y }) => `${"ABCDEFGHJKLMNOPQRSTUVWXYZ"[x]}.${y + 1}`;

// --- GAME ENGINE --- (Doesn't use ns, so it can be tested outside of the game)

const EMPTY = 0, BLACK = 1, WHITE = 2, WALL = 3, PASS = 0; // Position 0 is always a wall, so we can use it to represent passing

/** A board stored in flat arrays with a border of walls. Each chain of routers tracks its number of "pseudo-liberties" (an open node
 * is counted once for each router touching it), their sum, and the sum of their squares. This lets us know right away whether a chain
 * has a single open node left (and which one), without having to go through the whole chain. */
class GoBoard {
    constructor(size) {
        this.size = size;
        this.width = size + 2;
        const n = this.length = this.width * this.width;
        this.color = new Uint8Array(n).fill(WALL);
        this.head = new Int16Array(n); // Identifies the chain at each position
        this.next = new Int16Array(n); // Next router in the same chain (circular)
        this.chainSize = new Int16Array(n);
        this.libCount = new Int16Array(n);
        this.libSum = new Int32Array(n);
        this.libSquares = new Int32Array(n);
        this.empties = new Int16Array(n);
        this.emptyIndex = new Int16Array(n);
        this.emptyCount = 0;
        this.ko = 0; // Position which can't be played right now, as it would undo the last capture
        this.hash = 0;
        this.around = [1, -1, this.width, -this.width];
        this.diagonals = [this.width + 1, this.width - 1, -this.width + 1, -this.width - 1];
    }

    static fromStrings(columns) {
        const board = new GoBoard(columns.length);
        const routers = [];
        for (let x = 0; x < columns.length; x++)
            for (let y = 0; y < columns.length; y++) {
                const node = columns[x][y], p = board.position(x, y);
                if (node == '#') continue;
                board.color[p] = EMPTY;
                board.addEmpty(p);
                if (node != '.') routers.push([p, node == 'X' ? BLACK : WHITE]);
            }
        for (const [p, color] of routers) board.place(p, color);
        return board;
    }

    position(x, y) { return (x + 1) * this.width + y + 1; }
    coordinates(p) { return { x: Math.floor(p / this.width) - 1, y: p % this.width - 1 }; }

    copyFrom(other) {
        for (const key of ["color", "head", "next", "chainSize", "libCount", "libSum", "libSquares", "empties", "emptyIndex"])
            this[key].set(other[key]);
        this.emptyCount = other.emptyCount;
        this.ko = other.ko;
        this.hash = other.hash;
    }

    addEmpty(p) {
        this.emptyIndex[p] = this.emptyCount;
        this.empties[this.emptyCount++] = p;
    }

    addLiberty(chain, p) {
        this.libCount[chain]++;
        this.libSum[chain] += p;
        this.libSquares[chain] += p * p;
    }

    /** Whether the chain only has one open node left, found at libSum / libCount */
    inAtari(chain) {
        return this.libCount[chain] * this.libSquares[chain] == this.libSum[chain] * this.libSum[chain];
    }

    /** Put down a router without checking for captures. */
    place(p, color) {
        const { head, next, libCount, libSum, libSquares, chainSize } = this;
        const last = this.empties[--this.emptyCount], index = this.emptyIndex[p];
        this.empties[index] = last;
        this.emptyIndex[last] = index;
        this.color[p] = color;
        this.hash ^= zobrist[color][p];
        head[p] = next[p] = p;
        chainSize[p] = 1;
        libCount[p] = libSum[p] = libSquares[p] = 0;
        for (let i = 0; i < 4; i++) {
            const q = p + this.around[i], c = this.color[q];
            if (c == EMPTY) this.addLiberty(p, q);
            else if (c != WALL) {
                const chain = head[q];
                libCount[chain]--;
                libSum[chain] -= p;
                libSquares[chain] -= p * p;
            }
        }
        for (let i = 0; i < 4; i++) {
            const q = p + this.around[i];
            if (this.color[q] != color || head[q] == head[p]) continue;
            let from = head[p], to = head[q];
            if (chainSize[from] > chainSize[to]) [from, to] = [to, from];
            let r = from;
            do { head[r] = to; r = next[r]; } while (r != from);
            [next[from], next[to]] = [next[to], next[from]];
            chainSize[to] += chainSize[from];
            libCount[to] += libCount[from];
            libSum[to] += libSum[from];
            libSquares[to] += libSquares[from];
        }
    }

    /** Make a (legal) move, or pass */
    play(p, color) {
        this.ko = 0;
        if (p == PASS) return;
        this.place(p, color);
        const enemy = 3 - color;
        let captured = 0, lastCaptured = 0;
        for (let i = 0; i < 4; i++) {
            const q = p + this.around[i];
            if (this.color[q] != enemy || this.libCount[this.head[q]] > 0) continue;
            let r = q;
            do {
                this.color[r] = EMPTY;
                this.hash ^= zobrist[enemy][r];
                this.addEmpty(r);
                for (let j = 0; j < 4; j++)
                    if (this.color[r + this.around[j]] == color) this.addLiberty(this.head[r + this.around[j]], r);
                captured++;
                lastCaptured = r;
                r = this.next[r];
            } while (r != q);
        }
        if (captured == 1 && this.chainSize[this.head[p]] == 1 && this.libCount[p] == 1) this.ko = lastCaptured;
    }

    isLegal(p, color) {
        if (this.color[p] != EMPTY || p == this.ko) return false;
        for (let i = 0; i < 4; i++) {
            const q = p + this.around[i], c = this.color[q];
            if (c == EMPTY) return true;
            if (c != WALL && (c == color) != this.inAtari(this.head[q])) return true; // Connects to a safe chain, or captures
        }
        return false;
    }

    /** Whether a node is an "eye": surrounded by the color, in a way which can't be broken up by the enemy. Filling those is a bad idea. */
    isEye(p, color) {
        for (let i = 0; i < 4; i++) {
            const c = this.color[p + this.around[i]];
            if (c != color && c != WALL) return false;
        }
        let enemies = 0, walls = 0;
        for (let i = 0; i < 4; i++) {
            const c = this.color[p + this.diagonals[i]];
            if (c == WALL) walls = 1;
            else if (c == 3 - color) enemies++;
        }
        return enemies + walls < 2;
    }

    /** Number of open nodes (up to 2) that our chain would have after making this move */
    libertiesAfter(p, color) {
        let found = 0;
        for (let i = 0; i < 4; i++) {
            const q = p + this.around[i], c = this.color[q];
            let liberty = 0;
            if (c == EMPTY) liberty = q;
            else if (c == 3 - color && this.inAtari(this.head[q])) {
                if (this.chainSize[this.head[q]] > 1) return 2;
                liberty = q; // Capturing opens up this node
            }
            if (liberty && liberty != found) {
                if (found) return 2;
                found = liberty;
            }
        }
        for (let i = 0; i < 4; i++) {
            const q = p + this.around[i];
            if (this.color[q] != color || this.inAtari(this.head[q])) continue;
            let r = q;
            do {
                for (let j = 0; j < 4; j++) {
                    const s = r + this.around[j];
                    if (this.color[s] != EMPTY || s == p || s == found) continue;
                    if (found) return 2;
                    found = s;
                }
                r = this.next[r];
            } while (r != q);
        }
        return found ? 1 : 0;
    }

    /** Black's score minus white's (without komi) if the game ended right now. */
    score() {
        let total = 0;
        const seen = new Uint8Array(this.length);
        for (let p = 0; p < this.length; p++) {
            if (this.color[p] == BLACK) total++;
            else if (this.color[p] == WHITE) total--;
            else if (this.color[p] == EMPTY && !seen[p]) {
                const area = [p];
                let touching = 0;
                seen[p] = 1;
                for (let k = 0; k < area.length; k++)
                    for (const d of this.around) {
                        const q = area[k] + d, c = this.color[q];
                        if (c == EMPTY) { if (!seen[q]) seen[q] = 1, area.push(q); }
                        else if (c != WALL) touching |= c;
                    }
                total += touching == BLACK ? area.length : touching == WHITE ? -area.length : 0;
            }
        }
        return total;
    }

    /** Faster version of the above, for when there's nothing left to play, so that all open areas are just a node or two */
    finalScore() {
        let total = 0;
        for (let p = this.width; p < this.length - this.width; p++) {
            const c = this.color[p];
            if (c == BLACK) total++;
            else if (c == WHITE) total--;
            else if (c == EMPTY) {
                let touching = 0;
                for (let i = 0; i < 4; i++) {
                    const n = this.color[p + this.around[i]];
                    if (n != WALL) touching |= n;
                }
                total += touching == BLACK ? 1 : touching == WHITE ? -1 : 0;
            }
        }
        return total;
    }
}

// Random numbers used to give each board an (almost certainly) unique hash, by combining those of each router on the board
const zobrist = [0, 1, 2].map(() => Int32Array.from({ length: 21 * 21 }, () => Math.random() * 2 ** 32));

/** Returns the board after black makes the specified move */
function playMove(columns, { x, y }) {
    const board = GoBoard.fromStrings(columns);
    board.play(board.position(x, y), BLACK);
    return columns.map((column, i) => [...column].map((_, j) => ".XO#"[board.color[board.position(i, j)]]).join(''));
}

/** Finds the best move (for black by default) */
export class GoSearch {
    /** @param {string[]} columns The board, as returned by ns.go.getBoardState()
     * @param {string[][]} history Prior boards, which may not be repeated
     * @param {number} komi White's bonus points
     * @param {boolean} opponentPassed If so, the game ends if we pass as well
     * @param {number} color Whose turn it is */
    constructor(columns, history, komi, opponentPassed, color = BLACK) {
        this.root = GoBoard.fromStrings(columns);
        this.board = new GoBoard(columns.length);
        this.komi = komi;
        this.color = color;
        this.opponentPassed = opponentPassed;
        this.nodes = this.root.emptyCount;
        for (const c of this.root.color) if (c == BLACK || c == WHITE) this.nodes++;
        this.history = new Set(history.map(b => GoBoard.fromStrings(b).hash));
        this.lastMove = this.findLastMove(columns, history[0]);
        this.firstPlayed = new Uint8Array(this.root.length); // Which color was first to play at each position in the current simulation
        this.simulations = 0;
        this.tree = this.createNode(this.root, color, this.lastMove, opponentPassed);
    }

    findLastMove(columns, previous) {
        if (previous)
            for (let x = 0; x < columns.length; x++)
                for (let y = 0; y < columns.length; y++)
                    if (columns[x][y] == 'O' && previous[x][y] == '.') return this.root.position(x, y);
        return PASS;
    }

    searchFor(milliseconds) {
        const end = performance.now() + milliseconds;
        do { for (let i = 0; i < 10; i++) this.simulate(); } while (performance.now() < end);
    }

    /** Whether there's no point in thinking any longer */
    isDecided() {
        const { moves, visits } = this.tree;
        if (this.simulations < 1000) return false;
        if (moves.length == 1) return true;
        return Math.max(...visits) > 0.95 * this.simulations;
    }

    /** Moves from best to worst. There's always at least one */
    getBestMoves() {
        const { moves, visits, wins, values } = this.tree;
        const result = moves.map((p, i) => ({
            ...this.root.coordinates(p), pass: p == PASS, visits: visits[i],
            winRate: visits[i] ? wins[i] / visits[i] : 0, value: visits[i] ? values[i] / visits[i] : 0
        })).sort((a, b) => b.visits - a.visits);
        // Don't drag out the game when it has already been decided: Pass unless another move is better.
        const pass = result.find(m => m.pass);
        if (pass && pass != result[0] && pass.visits > 20 && pass.winRate > 0.95 && pass.value >= result[0].value - 0.003)
            return [pass, ...result.filter(m => m != pass)];
        return result;
    }

    /** Set up a new position in the tree, with an initial guess of how good each move is */
    createNode(board, color, lastMove, lastWasPass) {
        const moves = [], guesses = [];
        const nearby = new Set();
        if (lastMove != PASS) for (const d of [...board.around, ...board.diagonals]) nearby.add(lastMove + d);
        for (let k = 0; k < board.emptyCount; k++) {
            const p = board.empties[k];
            if (!board.isLegal(p, color) || board.isEye(p, color)) continue;
            let guess = 0.5, captures = 0, rescues = 0, contacts = 0, walls = 0;
            for (const d of board.around) {
                const q = p + d, c = board.color[q];
                if (c == WALL) walls++;
                else if (c != EMPTY) {
                    contacts++;
                    const chain = board.head[q];
                    if (!board.inAtari(chain)) continue;
                    if (c == color) rescues += board.chainSize[chain];
                    else captures += board.chainSize[chain];
                }
            }
            if (board.libertiesAfter(p, color) < 2) guess -= 0.3;
            else if (rescues) guess += 0.2 + 0.02 * Math.min(rescues, 5);
            if (captures) guess += 0.25 + 0.02 * Math.min(captures, 5);
            if (nearby.has(p)) guess += 0.1;
            if (walls && !contacts) guess -= 0.15; // It's rarely worth playing along the edge until there's something there
            moves.push(p);
            guesses.push(Math.min(0.95, Math.max(0.05, guess)));
        }
        // Passing is pointless early on, so save the effort of considering it.
        if (moves.length == 0 || lastWasPass || board.emptyCount < 0.5 * this.nodes) moves.push(PASS), guesses.push(0.4);
        const n = moves.length;
        return {
            moves, total: 0, visits: new Float64Array(n), values: new Float64Array(n), wins: new Float64Array(n),
            raveVisits: new Float64Array(n).fill(raveGuessWeight), raveValues: Float64Array.from(guesses, g => g * raveGuessWeight),
            children: new Array(n).fill(null),
        };
    }

    selectMove(node) {
        const exploration = explorationWeight * Math.sqrt(Math.log(node.total + 1));
        let best = -1, bestValue = -Infinity;
        for (let i = 0; i < node.moves.length; i++) {
            const n = node.visits[i], r = node.raveVisits[i];
            if (n < 0) continue; // Found to be illegal
            const beta = r / (r + n + r * n * raveBias);
            const value = (n ? (1 - beta) * node.values[i] / n : 0) + beta * node.raveValues[i] / r + exploration / Math.sqrt(n + 1);
            if (value > bestValue) bestValue = value, best = i;
        }
        return best;
    }

    /** Play one game to the end: At first using the tree to choose moves, then (nearly) at random. */
    simulate() {
        const { board, firstPlayed } = this;
        board.copyFrom(this.root);
        firstPlayed.fill(0);
        const path = [], boards = [];
        let node = this.tree, color = this.color, lastMove = this.lastMove, passes = this.opponentPassed ? 1 : 0, score = null;
        while (true) {
            const i = this.selectMove(node);
            if (i < 0) break; // All moves turned out to be illegal. Rare enough that we don't care what happens next.
            const p = node.moves[i];
            board.play(p, color);
            if (p != PASS) {
                if (this.history.has(board.hash) || boards.includes(board.hash)) { // Repeats a previous board
                    if (node.moves.length > 1) node.visits[i] = -1; // Never try this again
                    if (node == this.tree && node.moves.length == 1) node.moves[0] = PASS;
                    return;
                }
                boards.push(board.hash);
                if (!firstPlayed[p]) firstPlayed[p] = color;
            }
            path.push(node, i);
            passes = p == PASS ? passes + 1 : 0;
            lastMove = p;
            color = 3 - color;
            if (passes >= 2) { score = board.score(); break; }
            if (!node.children[i]) {
                // Wait for a second visit before creating the next node, to save memory
                if (node.visits[i] >= 1) node.children[i] = this.createNode(board, color, lastMove, p == PASS);
                break;
            }
            node = node.children[i];
        }
        score ??= this.playout(color, lastMove);

        const margin = score - this.komi, won = margin >= 0 ? 1 : 0;
        // Winning is what matters most, but a higher score increases our bonus (and tells us which move is best if we always win or lose)
        const value = (1 - scoreWeight) * won + scoreWeight * (0.5 + 0.5 * margin / (this.nodes + this.komi));
        for (let k = 0, player = this.color; k < path.length; k += 2, player = 3 - player) {
            const n = path[k], i = path[k + 1], v = player == BLACK ? value : 1 - value;
            n.total++;
            n.visits[i]++;
            n.values[i] += v;
            n.wins[i] += player == BLACK ? won : 1 - won;
            for (let j = 0; j < n.moves.length; j++)
                if (firstPlayed[n.moves[j]] == player) n.raveVisits[j]++, n.raveValues[j] += v;
        }
        this.simulations++;
    }

    /** Finish the game with random moves, except for obvious captures and rescues. Returns the final score. */
    playout(color, lastMove) {
        const { board, firstPlayed } = this;
        for (let passes = 0, turns = 3 * this.nodes; passes < 2 && turns > 0; turns--) {
            let p = lastMove != PASS && Math.random() < 0.9 ? this.findUrgentMove(color, lastMove) : PASS;
            if (p == PASS) p = this.findRandomMove(color);
            board.play(p, color);
            if (p == PASS) passes++;
            else {
                passes = 0;
                if (!firstPlayed[p]) firstPlayed[p] = color;
            }
            lastMove = p;
            color = 3 - color;
        }
        return board.finalScore();
    }

    /** Capture the router that was just played, or save a chain it put in danger */
    findUrgentMove(color, lastMove) {
        const { board } = this;
        const chain = board.head[lastMove];
        if (board.color[lastMove] == 3 - color && board.inAtari(chain)) {
            const p = board.libSum[chain] / board.libCount[chain];
            if (board.isLegal(p, color)) return p;
        }
        for (let i = 0; i < 4; i++) {
            const q = lastMove + board.around[i];
            if (board.color[q] != color || !board.inAtari(board.head[q])) continue;
            // Capture one of the chains surrounding us if possible
            let r = q;
            do {
                for (let j = 0; j < 4; j++) {
                    const s = r + board.around[j];
                    if (board.color[s] != 3 - color || !board.inAtari(board.head[s])) continue;
                    const p = board.libSum[board.head[s]] / board.libCount[board.head[s]];
                    if (board.isLegal(p, color)) return p;
                }
                r = board.next[r];
            } while (r != q);
            const p = board.libSum[board.head[q]] / board.libCount[board.head[q]];
            if (board.isLegal(p, color) && board.libertiesAfter(p, color) >= 2) return p;
        }
        return PASS;
    }

    findRandomMove(color) {
        const { board } = this;
        const count = board.emptyCount;
        if (count == 0) return PASS;
        let k = Math.floor(Math.random() * count), risky = PASS;
        for (let i = 0; i < count; i++, k++) {
            if (k >= count) k = 0;
            const p = board.empties[k];
            if (!board.isLegal(p, color) || board.isEye(p, color)) continue;
            if (board.libertiesAfter(p, color) >= 2) return p;
            // Can be captured right away. Only do this with a lone router, or if there's nothing else to do.
            let connects = false;
            for (let j = 0; j < 4; j++) if (board.color[p + board.around[j]] == color) connects = true;
            if (!connects && Math.random() < 0.5) return p;
            if (!connects || risky == PASS) risky = p;
        }
        return risky;
    }
}

// Tuned by playing against the game's own AI
const explorationWeight = 0.15; // How much to favor moves which haven't been explored much
const raveGuessWeight = 10; // Number of simulations our initial guesses are worth
const raveBias = 0.004; // The higher, the sooner we disregard RAVE (results from other simulations where the move was played later on)
const scoreWeight = 0.15; // Importance of the score, compared to winning
