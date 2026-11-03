const express = require('express');
const http = require('http');
const path = require('path');
const { randomInt } = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const rooms = new Map();
const TURN_DURATION_MS = 30000;
const COUNTDOWN_DURATION_MS = 4000;
const DECK_THEMES = ['red', 'yellow', 'dollar', 'cyber', 'seven', 'eight'];
const suits = ['hearts', 'diamonds', 'clubs', 'spades'];
const symbols = { hearts: '♥', diamonds: '♦', clubs: '♣', spades: '♠' };

app.use(express.static(path.join(__dirname, 'public')));

function makeDeck(size) {
	const ranks = size === 52 ? ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'] : ['6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
	const cards = suits.flatMap((suit) => ranks.map((rank, index) => ({
		id: `${suit}-${rank}`, suit, symbol: symbols[suit], rank,
		value: index + (size === 52 ? 2 : 6),
	})));
	for (let i = cards.length - 1; i > 0; i -= 1) {
		const j = randomInt(i + 1);
		[cards[i], cards[j]] = [cards[j], cards[i]];
	}
	return cards;
}

function next(room, id, include = false) {
	const start = room.players.findIndex((player) => player.id === id);
	for (let offset = include ? 0 : 1; offset <= room.players.length; offset += 1) {
		const player = room.players[(start + offset + room.players.length) % room.players.length];
		if (player && !player.finished) return player;
	}
	return null;
}

function playerView(player) {
	return { id: player.id, name: player.name, team: player.team, count: player.hand.length, finished: player.finished, connected: player.connected, pagonRank: player.pagonRank, pagonCount: player.pagonCount };
}

function broadcastLobby(room) {
	const data = { code: room.code, hostId: room.hostId, players: room.players.map(playerView), settings: room.settings };
	room.players.filter((player) => player.connected).forEach((player) => io.to(player.id).emit('lobby', data));
}

function broadcastGame(room) {
	room.players.filter((player) => player.connected).forEach((player) => io.to(player.id).emit('game', {
		code: room.code, hostId: room.hostId, players: room.players.map(playerView),
		settings: room.settings, hand: player.hand,
		trump: room.game.trump, trumpCard: room.game.trumpCard,
		attackerId: room.game.attackerId, defenderId: room.game.defenderId,
		table: room.game.table, lastTrick: room.game.lastTrick, discardCount: room.game.discard.length,
		discardTop: room.game.discard.at(-1) || null,
		pagonEligibleId: room.game.pagonEligibleId,
		lastPagonHit: room.game.lastPagonHit,
		animatingCardIds: room.game.animatingCardIds,
		currentTurnId: room.game.currentTurnId,
		turnStartedAt: room.game.turnStartedAt,
		turnEndsAt: room.game.turnEndsAt,
		countdownEndsAt: room.game.countdownEndsAt,
		turnDurationMs: TURN_DURATION_MS,
		status: room.game.status, winnerId: room.game.winnerId,
		message: room.game.message, deckCount: room.game.deck.length,
		drawPileCount: Math.max(0, room.game.deck.length - 1),
	}));
}

function joinRoom(socket, room, name, team, pagonRank, playerKey) {
	const playerName = String(name || '').trim().slice(0, 18);
	if (!playerName) throw new Error('Lütfen önce ismini gir.');
	const stableKey = String(playerKey || socket.id).slice(0, 100);
	const existing = room.players.find((player) => player.playerKey === stableKey);
	if (existing) {
		const previousId = existing.id;
		clearTimeout(existing.reconnectTimer);
		existing.id = socket.id;
		existing.connected = true;
		existing.reconnectTimer = null;
		if (room.hostKey === stableKey) room.hostId = socket.id;
		if (room.game) {
			['attackerId', 'defenderId', 'currentTurnId', 'pagonEligibleId'].forEach((key) => {
				if (room.game[key] === previousId) room.game[key] = socket.id;
			});
		}
		socket.join(room.code);
		return existing;
	}
	if (room.phase !== 'lobby') throw new Error('Oyun başlamış. Yenilemeden sonra aynı oturumla bağlanabilirsin.');
	if (room.players.length >= 6) throw new Error('Masa dolu; en fazla 6 kişi.');
	const validRanks = ['6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2', '3', '4', '5'];
	const playerRank = validRanks.includes(pagonRank) ? pagonRank : '6';
	room.players.push({ id: socket.id, playerKey: stableKey, name: playerName, team: team === 'gold' ? 'gold' : 'black', hand: [], pagonRank: playerRank, pagonCount: 0, finished: false, connected: true, reconnectTimer: null });
	socket.join(room.code);
}

function start(room) {
	if (room.players.length < 2) throw new Error('Başlamak için en az 2 oyuncu gerekli.');
	const deck = makeDeck(room.settings.cardCount);
	const trumpCard = deck.pop();
	room.players.forEach((player) => { player.hand = []; player.finished = false; });
	if (room.settings.cheatMode) {
		const lucky = room.players.find((player) => player.id === room.settings.luckyPlayerId) || room.players[0];
		const sorted = deck.slice().sort((a, b) => b.value - a.value);
		lucky.hand = sorted.slice(0, 6);
		const selected = new Set(lucky.hand.map((card) => card.id));
		deck.splice(0, deck.length, ...deck.filter((card) => !selected.has(card.id)));
	}
	for (let round = 0; round < 6; round += 1) {
		room.players.forEach((player) => {
			if (player.hand.length < 6 && deck.length) player.hand.push(deck.pop());
		});
	}
	deck.unshift(trumpCard);
	const opener = room.players.slice().sort((a, b) => {
		const lowTrump = (player) => Math.min(99, ...player.hand.filter((card) => card.suit === trumpCard.suit).map((card) => card.value));
		return lowTrump(a) - lowTrump(b);
	})[0];
	room.phase = 'game';
	const firstDefender = next(room, opener.id);
	room.game = { deck, trump: trumpCard.suit, trumpCard, attackerId: opener.id, defenderId: firstDefender.id, trickLimit: Math.min(6, firstDefender.hand.length), currentTurnId: opener.id, turnStartedAt: null, turnEndsAt: null, countdownEndsAt: Date.now() + COUNTDOWN_DURATION_MS, table: [], lastTrick: [], pagonEligibleId: null, animatingCardIds: [], discard: [], status: 'countdown', message: room.settings.cheatMode ? 'Oyun birazdan başlıyor. Şanslı koltuk ayarı açık.' : 'Oyun birazdan başlıyor.' };
	room.game.lastPagonHit = null;
	clearTimeout(room.turnTimer);
	room.turnTimer = setTimeout(() => {
		if (room.game?.status !== 'countdown') return;
		room.game.status = 'playing';
		room.game.countdownEndsAt = null;
		room.game.message = 'Oyun başladı. Saldıran kartını seç.';
		beginTurn(room, room.game.currentTurnId);
		broadcastGame(room);
	}, COUNTDOWN_DURATION_MS);
}

function beginTurn(room, playerId) {
	const game = room.game;
	if (!game || game.status !== 'playing') return;
	clearTimeout(room.turnTimer);
	game.currentTurnId = playerId;
	game.turnStartedAt = Date.now();
	game.turnEndsAt = game.turnStartedAt + TURN_DURATION_MS;
	room.turnTimer = setTimeout(() => {
		if (room.game !== game || game.status !== 'playing' || game.turnEndsAt > Date.now()) return;
		applyTimeoutPenalty(room);
		if (game.status === 'playing') beginTurn(room, game.currentTurnId);
		broadcastGame(room);
	}, TURN_DURATION_MS);
}

function applyTimeoutPenalty(room) {
	const game = room.game;
	const player = room.players.find((item) => item.id === game.currentTurnId);
	if (!player) return;
	game.animatingCardIds = [];
	if (player.id === game.defenderId && game.table.some((pair) => !pair.defense)) {
		finishTrick(room, true);
		game.message = `${player.name} süresi dolduğu için kartları ceza olarak aldı.`;
		return;
	}
	if (player.id !== game.attackerId) return;
	if (game.table.length && game.table.every((pair) => pair.defense)) {
		finishTrick(room, false);
		game.message = `${player.name} süresinde eli bitirmedi; saldırı sırası ${room.players.find((item) => item.id === game.attackerId)?.name || 'sıradaki oyuncuya'} geçti.`;
		return;
	}
	const nextAttacker = next(room, player.id);
	if (!nextAttacker) return;
	game.attackerId = nextAttacker.id;
	game.defenderId = next(room, nextAttacker.id).id;
	game.currentTurnId = nextAttacker.id;
	game.message = `${player.name} süresinde saldırmadı; saldırı sırası ${nextAttacker.name} oyuncusuna geçti.`;
}

function canBeat(card, attack, trump) {
	return card.suit === attack.suit ? card.value > attack.value : card.suit === trump && attack.suit !== trump;
}

function nextPagonRank(rank, cardCount) {
	const ranks = cardCount === 52 ? ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'] : ['6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
	const currentIndex = ranks.indexOf(rank);
	const startIndex = ranks.indexOf('6');
	return ranks[currentIndex < 0 ? startIndex : (currentIndex + 1) % ranks.length];
}

function registerPagonHit(room, player, card) {
	const game = room.game;
	const activePlayers = room.players.filter((item) => !item.finished);
	if (activePlayers.length !== 2 || game.pagonEligibleId !== player.id || player.hand.length !== 0 || card.rank !== player.pagonRank) return false;
	const hitRank = player.pagonRank;
	player.pagonRank = nextPagonRank(hitRank, room.settings.cardCount);
	player.pagonCount += 1;
	game.pagonEligibleId = null;
	game.lastPagonHit = { playerName: player.name, rank: hitRank, nextRank: player.pagonRank };
	game.message = `${player.name} son kartıyla ${hitRank} Pagon'u vurdu. Yeni hedef: ${player.pagonRank}.`;
	return true;
}

function finishTrick(room, takeCards) {
	const game = room.game;
	const defender = room.players.find((player) => player.id === game.defenderId);
	const cards = game.table.flatMap((pair) => [pair.attack, pair.defense].filter(Boolean));
	const oldAttacker = game.attackerId;
	game.lastTrick = game.table.map((pair) => ({ attack: pair.attack, defense: pair.defense }));
	if (takeCards) defender.hand.push(...cards); else game.discard.push(...cards);
	game.pagonEligibleId = takeCards ? oldAttacker : null;
	game.table = [];
	const order = [];
	let player = room.players.find((item) => item.id === oldAttacker);
	for (let i = 0; i < room.players.length; i += 1) {
		if (player && !order.includes(player)) order.push(player);
		player = player ? next(room, player.id) : null;
	}
	if (!order.includes(defender)) order.push(defender);
	order.forEach((item) => { while (item.hand.length < 6 && game.deck.length) item.hand.push(game.deck.pop()); });
	if (!game.deck.length) room.players.forEach((item) => { if (!item.hand.length) item.finished = true; });
	const alive = room.players.filter((item) => !item.finished);
	if (alive.length <= 1) {
		game.status = 'finished';
		game.turnEndsAt = null;
		const winner = room.players.find((item) => item.finished);
		game.winnerId = winner?.id || null;
		game.message = alive[0] ? `${alive[0].name} durak oldu.` : 'El berabere bitti.';
		return;
	}
	const attacker = takeCards ? next(room, defender.id) : next(room, defender.id, true);
	game.attackerId = attacker.id;
	game.defenderId = next(room, attacker.id).id;
	game.trickLimit = Math.min(6, room.players.find((item) => item.id === game.defenderId).hand.length);
	game.currentTurnId = attacker.id;
	game.message = takeCards ? `${defender.name} kartları aldı.` : `${defender.name} saldırıları savundu.`;
}

function act(room, playerId, action) {
	const game = room.game;
	const player = room.players.find((item) => item.id === playerId);
	if (!game || game.status !== 'playing' || !player || player.finished) throw new Error('Oyun hamleye hazır değil.');
	game.animatingCardIds = [];
	if (action.type === 'attack') {
		if (game.attackerId !== playerId || game.currentTurnId !== playerId) throw new Error('Saldırı sırası sende değil.');
		const index = player.hand.findIndex((card) => card.id === action.cardId);
		if (index < 0) throw new Error('Bu kart elinde yok.');
		if (game.table.length >= game.trickLimit || game.table.length >= 6) throw new Error('Bu elde en fazla 6 saldırı çifti oynanabilir.');
		if (game.table.length) {
			const ranks = new Set(game.table.flatMap((pair) => [pair.attack.rank, pair.defense?.rank].filter(Boolean)));
			if (!ranks.has(player.hand[index].rank)) throw new Error('Masadaki kartlardan biriyle aynı değeri seç.');
		}
		game.lastTrick = [];
		const [card] = player.hand.splice(index, 1);
		registerPagonHit(room, player, card);
		game.animatingCardIds = [card.id];
		game.table.push({ attack: card, defense: null });
		game.currentTurnId = game.defenderId;
		game.message = `${player.name} saldırdı.`;
	} else if (action.type === 'defend') {
		if (game.defenderId !== playerId || game.currentTurnId !== playerId) throw new Error('Savunma sırası sende değil.');
		const pair = game.table.find((item) => item.attack.id === action.targetId && !item.defense);
		const index = player.hand.findIndex((card) => card.id === action.cardId);
		if (!pair || index < 0 || !canBeat(player.hand[index], pair.attack, game.trump)) throw new Error('Bu kart saldırıyı savunamaz.');
		pair.defense = player.hand.splice(index, 1)[0];
		game.currentTurnId = game.table.every((item) => item.defense) ? game.attackerId : game.defenderId;
		const pagonHit = registerPagonHit(room, player, pair.defense);
		game.animatingCardIds = [pair.defense.id];
		if (!pagonHit) game.message = `${player.name} savundu.`;
		if (room.settings.fastPlay && game.table.every((item) => item.defense)) finishTrick(room, false);
	} else if (action.type === 'transfer') {
		if (room.settings.mode !== 'transfer' || game.defenderId !== playerId || game.currentTurnId !== playerId) throw new Error('Bu masada transfer yapılamaz.');
		const target = game.table.find((item) => item.attack.id === action.targetId && !item.defense);
		const index = player.hand.findIndex((card) => card.id === action.cardId);
		const nextDefender = next(room, playerId);
		if (!target || index < 0 || player.hand[index].rank !== target.attack.rank || !nextDefender || nextDefender.id === game.attackerId) throw new Error('Aynı değerdeki bir kartı seçerek saldırıyı aktar.');
		if (game.table.length >= 6 || game.table.length >= nextDefender.hand.length) throw new Error('Sonraki oyuncunun eli transfer için yetersiz.');
		const [card] = player.hand.splice(index, 1);
		game.animatingCardIds = [card.id];
		game.table.push({ attack: card, defense: null });
		game.defenderId = nextDefender.id;
		game.trickLimit = Math.min(6, nextDefender.hand.length);
		game.currentTurnId = nextDefender.id;
		game.message = `${player.name} saldırıyı ${nextDefender.name} oyuncusuna aktardı.`;
	} else if (action.type === 'take') {
		if (game.defenderId !== playerId || game.currentTurnId !== playerId) throw new Error('Savunma sırası sende değil.');
		if (!game.table.some((pair) => !pair.defense)) throw new Error('Savunulmamış saldırı kalmadı.');
		finishTrick(room, true);
	} else if (action.type === 'finish') {
		if (game.attackerId !== playerId || game.currentTurnId !== playerId || !game.table.length || game.table.some((item) => !item.defense)) throw new Error('Önce bütün saldırılar savunulmalı.');
		finishTrick(room, false);
	} else throw new Error('Geçersiz hamle.');
}

io.on('connection', (socket) => {
		socket.on('create', (data = {}, acknowledge = () => {}) => {
		try {
			const code = Math.random().toString(36).slice(2, 6).toUpperCase();
			const room = { code, hostId: socket.id, hostKey: String(data.playerKey || socket.id), phase: 'lobby', players: [], settings: { mode: data.mode || 'classic', cardCount: Number(data.cardCount) === 52 ? 52 : 36, deckTheme: DECK_THEMES.includes(data.deckTheme) ? data.deckTheme : 'red', fastPlay: Boolean(data.fastPlay), cheatMode: Boolean(data.cheatMode), luckyPlayerId: socket.id } };
			rooms.set(code, room);
			joinRoom(socket, room, data.name, data.team, data.pagonRank, data.playerKey);
			acknowledge({ code });
			socket.emit('joined', code);
			broadcastLobby(room);
		} catch (error) { acknowledge({ error: error.message }); socket.emit('notice', error.message); }
	});
	socket.on('join', ({ code, name, team, pagonRank, playerKey } = {}, acknowledge = () => {}) => {
		try {
			const room = rooms.get(String(code || '').toUpperCase());
			if (!room) throw new Error('Masa bulunamadı.');
			joinRoom(socket, room, name, team, pagonRank, playerKey);
			acknowledge({ code: room.code });
			socket.emit('joined', room.code);
			room.phase === 'lobby' ? broadcastLobby(room) : broadcastGame(room);
		} catch (error) { acknowledge({ error: error.message }); socket.emit('notice', error.message); }
	});
	socket.on('team', ({ code, team } = {}) => {
		const room = rooms.get(code);
		const player = room?.players.find((item) => item.id === socket.id);
		if (!player || room.phase !== 'lobby') return socket.emit('notice', 'Takım lobbyde değiştirilebilir.');
		player.team = team === 'gold' ? 'gold' : 'black';
		broadcastLobby(room);
	});
	socket.on('settings', ({ code, settings = {} } = {}) => {
		const room = rooms.get(code);
		if (!room || room.hostId !== socket.id || room.phase !== 'lobby') return socket.emit('notice', 'Ayarları masa sahibi değiştirebilir.');
		room.settings = { ...room.settings, ...settings, cardCount: Number(settings.cardCount) === 52 ? 52 : 36, deckTheme: DECK_THEMES.includes(settings.deckTheme) ? settings.deckTheme : room.settings.deckTheme, luckyPlayerId: settings.luckyPlayerId || socket.id };
		broadcastLobby(room);
	});
	socket.on('start', ({ code } = {}) => {
		try {
			const room = rooms.get(code);
			if (!room || room.hostId !== socket.id) throw new Error('Oyunu masa sahibi başlatabilir.');
			start(room);
			broadcastGame(room);
		} catch (error) { socket.emit('notice', error.message); }
	});
	socket.on('action', ({ code, action } = {}) => {
		try {
			const room = rooms.get(code);
			if (!room) throw new Error('Masa bulunamadı.');
			act(room, socket.id, action || {});
			if (room.game.status === 'playing') beginTurn(room, room.game.currentTurnId);
			else clearTimeout(room.turnTimer);
			broadcastGame(room);
		} catch (error) { socket.emit('notice', error.message); }
	});
	socket.on('chat:send', ({ code, text } = {}) => {
		const room = rooms.get(String(code || '').toUpperCase());
		const player = room?.players.find((item) => item.id === socket.id && item.connected);
		const message = String(text || '').trim().slice(0, 200);
		if (!room || !player || !message) return;
		const payload = { playerName: player.name, playerKey: player.playerKey, text: message, sentAt: Date.now() };
		room.players.filter((item) => item.connected).forEach((item) => io.to(item.id).emit('chat:message', payload));
	});
	socket.on('leave', ({ code } = {}) => {
		const room = rooms.get(code);
		if (!room) return;
		const leaving = room.players.find((player) => player.id === socket.id);
		if (leaving) clearTimeout(leaving.reconnectTimer);
		room.players = room.players.filter((player) => player.id !== socket.id);
		socket.leave(code);
		if (!room.players.length) {
			clearTimeout(room.turnTimer);
			rooms.delete(code);
		}
		else {
			if (room.hostKey === leaving?.playerKey) {
				const nextHost = room.players.find((player) => player.connected) || room.players[0];
				room.hostKey = nextHost.playerKey;
				room.hostId = nextHost.id;
			}
			if (room.phase === 'game' && room.game?.status === 'playing') {
				room.game.status = 'finished';
				room.game.turnEndsAt = null;
				clearTimeout(room.turnTimer);
				room.game.message = `${leaving?.name || 'Oyuncu'} masadan ayrıldı.`;
			}
			room.phase === 'lobby' ? broadcastLobby(room) : broadcastGame(room);
		}
	});
	socket.on('disconnect', () => {
		for (const [code, room] of rooms) {
			const player = room.players.find((item) => item.id === socket.id);
			if (!player) continue;
			player.connected = false;
			player.reconnectTimer = setTimeout(() => {
				if (player.connected) return;
				if (room.phase === 'game' && room.game?.status !== 'finished') {
					room.game.status = 'finished';
					room.game.turnEndsAt = null;
					clearTimeout(room.turnTimer);
					room.game.message = `${player.name} 60 saniye içinde bağlanmadı; masa kapandı.`;
					broadcastGame(room);
					return;
				}
				room.players = room.players.filter((item) => item !== player);
				if (room.hostKey === player.playerKey) {
					const nextHost = room.players.find((item) => item.connected) || room.players[0];
					room.hostKey = nextHost?.playerKey;
					room.hostId = nextHost?.id;
				}
				if (!room.players.length) rooms.delete(code);
				else broadcastLobby(room);
			}, 60000);
			room.phase === 'lobby' ? broadcastLobby(room) : broadcastGame(room);
		}
	});
});

const port = Number(process.env.PORT) || 3000;
server.listen(port, '0.0.0.0', () => console.log(`Durak hazır: http://localhost:${port}`));
