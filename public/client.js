const socket = io();
const view = document.querySelector('#view');
const connection = document.querySelector('.connection');
const connectionStatus = document.querySelector('#connection-status');
const toast = document.querySelector('#toast');
localStorage.removeItem('durak-coins');
const profile = {
  name: localStorage.getItem('durak-name') || '',
  team: localStorage.getItem('durak-team') || 'gold',
  pagonRank: localStorage.getItem('durak-pagon-rank') || '6',
  deckTheme: localStorage.getItem('durak-card-theme') || 'red',
};
let playerKey = sessionStorage.getItem('durak-player-key');
if (!playerKey) {
  playerKey = globalThis.crypto?.randomUUID?.() || `player-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  sessionStorage.setItem('durak-player-key', playerKey);
}
let roomCode = '';
let lobby = null;
let game = null;
let selectedTarget = '';
let transferSelection = false;
let toastTimer;
let animationTimer;
let audioContext;
let newlyDealtCardIds = new Set();
let newlyDealtOpponentIds = new Set();
let previousAnimatedCardIds = new Set();
let activeCardDrag = null;
let suppressCardClick = false;
let lastHalfBeepDeadline = 0;
let chatMessages = [];
let gameNotifications = [];
let activeGamePanel = 'chat';

function esc(value) { return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char])); }
function prepareCardAudio() {
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    audioContext ||= new AudioContext();
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
  } catch {}
}
function playCardSound(kind) {
  try {
    prepareCardAudio();
    if (!audioContext) return;
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    const now = audioContext.currentTime;
    const isDeal = kind === 'deal';
    oscillator.type = isDeal ? 'sine' : 'triangle';
    oscillator.frequency.setValueAtTime(isDeal ? 690 : 410, now);
    oscillator.frequency.exponentialRampToValueAtTime(isDeal ? 470 : 250, now + (isDeal ? 0.11 : 0.07));
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(isDeal ? 0.045 : 0.065, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + (isDeal ? 0.13 : 0.09));
    oscillator.connect(gain);
    gain.connect(audioContext.destination);
    oscillator.start(now);
    oscillator.stop(now + (isDeal ? 0.14 : 0.1));
  } catch {}
}
function playSignalSound(kind) {
  try {
    prepareCardAudio();
    if (!audioContext) return;
    const now = audioContext.currentTime;
    const notes = kind === 'start' ? [520, 780] : kind === 'end' ? [650, 430] : [880];
    notes.forEach((frequency, index) => {
      const start = now + index * 0.1;
      const oscillator = audioContext.createOscillator();
      const gain = audioContext.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(kind === 'timer' ? 0.045 : 0.055, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.11);
      oscillator.connect(gain);
      gain.connect(audioContext.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.12);
    });
  } catch {}
}
function notify(message) {
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}
async function copyText(text, successMessage) {
  try {
    await navigator.clipboard.writeText(text);
    notify(successMessage);
  } catch {
    const field = document.createElement('textarea');
    field.value = text;
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.append(field);
    field.select();
    const copied = document.execCommand('copy');
    field.remove();
    notify(copied ? successMessage : text);
  }
}
document.querySelector('#pagon-rank').textContent = profile.pagonRank;

socket.on('connect', () => {
  connection.classList.add('online');
  connection.classList.remove('offline');
  connectionStatus.setAttribute('aria-label', 'Çevrimiçi');
  connectionStatus.title = 'Çevrimiçi';
  const savedRoomCode = sessionStorage.getItem('durak-room-code');
  if (savedRoomCode) {
    socket.timeout(5000).emit('join', { code: savedRoomCode, name: profile.name, team: profile.team, pagonRank: profile.pagonRank, playerKey }, (error, result) => {
      if (error || result?.error) {
        sessionStorage.removeItem('durak-room-code');
        notify(result?.error || 'Masa yeniden açılamadı.');
      } else roomCode = result.code;
    });
  }
});
socket.on('disconnect', () => {
  connection.classList.remove('online');
  connection.classList.add('offline');
  connectionStatus.setAttribute('aria-label', 'Bağlantı koptu');
  connectionStatus.title = 'Bağlantı koptu';
});
socket.on('notice', notify);
socket.on('chat:message', (message) => {
  chatMessages.push(message);
  if (chatMessages.length > 100) chatMessages.shift();
  if (game) renderGame();
});
socket.on('joined', (code) => { roomCode = code; sessionStorage.setItem('durak-room-code', code); });
socket.on('lobby', (state) => { lobby = state; roomCode = state.code; sessionStorage.setItem('durak-room-code', state.code); game = null; renderLobby(); });
socket.on('game', (state) => {
  const previousStatus = game?.status;
  const previousMessage = game?.message;
  if (previousMessage && state.message && state.message !== previousMessage && !state.message.includes('oynuyor')) {
    gameNotifications.unshift({ text: state.message, sentAt: Date.now() });
    if (gameNotifications.length > 50) gameNotifications.pop();
  }
  if (previousStatus === 'countdown' && state.status === 'playing') playSignalSound('start');
  if (state.status === 'finished' && previousStatus !== 'finished') playSignalSound('end');
  const previousHand = new Set(game?.hand.map((card) => card.id) || []);
  const previousCounts = new Map(game?.players.map((player) => [player.id, player.count]) || []);
  newlyDealtCardIds = new Set(state.hand.filter((card) => !previousHand.has(card.id)).map((card) => card.id));
  newlyDealtOpponentIds = new Set(state.players.filter((player) => player.id !== socket.id && player.count > (previousCounts.get(player.id) || 0)).map((player) => player.id));
  const animatedIds = new Set(state.animatingCardIds || []);
  const playedNewCard = [...animatedIds].some((id) => !previousAnimatedCardIds.has(id));
  if (newlyDealtCardIds.size || newlyDealtOpponentIds.size) playCardSound('deal');
  else if (playedNewCard) playCardSound('play');
  previousAnimatedCardIds = animatedIds;
  game = state;
  lobby = null;
  roomCode = state.code;
  sessionStorage.setItem('durak-room-code', state.code);
  const myPlayer = state.players.find((player) => player.id === socket.id);
  if (myPlayer) {
    profile.pagonRank = myPlayer.pagonRank;
    localStorage.setItem('durak-pagon-rank', profile.pagonRank);
    document.querySelector('#pagon-rank').textContent = profile.pagonRank;
  }
  renderGame();
  clearTimeout(animationTimer);
  animationTimer = setTimeout(() => {
    newlyDealtCardIds.clear();
    newlyDealtOpponentIds.clear();
    renderGame();
  }, 650);
});

function homeTemplate() {
  return `<div class="home-grid">
    <section class="panel home-intro">
      <div class="intro-copy">
        <div class="eyebrow">Özel kart salonu · 01</div>
        <h1>Masa hazır.<br>Kim saldırıyor?</h1>
        <p>Durak masanı kur, takımını seç ve arkadaşlarını davet et. Son iki oyuncuda Pagon hedef kartını son kartınla vur.</p>
      </div>
      <div class="table-art" aria-hidden="true"><div class="art-cards"><div class="art-card"><span>A<br>♠</span><span class="center-suit">♠</span></div><div class="art-card red"><span>K<br>♦</span><span class="center-suit">♦</span></div><div class="art-card"><span>10<br>♣</span><span class="center-suit">♣</span></div></div></div>
      <div class="intro-bottom"><div class="intro-stats"><div><b>2–6</b><span>oyuncu</span></div><div><b>36 / 52</b><span>kartlık deste</span></div><div><b>${esc(profile.pagonRank)}</b><span>pagon hedefi</span></div></div></div>
    </section>
    <section class="panel setup-panel">
      <div class="eyebrow">Oyuncu kaydı</div><h2>Yerini al</h2>
      <div class="form-row"><label class="field-label" for="player-name">Masa adı</label><input id="player-name" class="field" maxlength="18" placeholder="Adını yaz" required value="${esc(profile.name)}"></div>
      <div class="form-row"><span class="field-label">Takımını seç</span><div class="team-picker"><button class="team-option ${profile.team === 'gold' ? 'active' : ''}" data-team="gold"><span>◆</span>Altın</button><button class="team-option ${profile.team === 'black' ? 'active' : ''}" data-team="black"><span>♣</span>Gece</button></div></div>
      <div class="form-row setting-grid"><div><label class="field-label" for="mode">Oyun modu</label><select class="field" id="mode"><option value="classic">Klasik</option><option value="teams">Takımlar</option><option value="transfer">Transferli</option></select></div><div><label class="field-label" for="card-count">Deste</label><select class="field" id="card-count"><option value="36">36 kart</option><option value="52">52 kart</option></select></div></div>
      <div class="form-row"><label class="field-label" for="deck-theme">Kart sırtı</label><select class="field" id="deck-theme"><option value="red" ${profile.deckTheme === 'red' ? 'selected' : ''}>Kırmızı</option><option value="yellow" ${profile.deckTheme === 'yellow' ? 'selected' : ''}>Sarı</option><option value="dollar" ${profile.deckTheme === 'dollar' ? 'selected' : ''}>Dolar</option><option value="cyber" ${profile.deckTheme === 'cyber' ? 'selected' : ''}>Cyber</option><option value="seven" ${profile.deckTheme === 'seven' ? 'selected' : ''}>7 deste</option><option value="eight" ${profile.deckTheme === 'eight' ? 'selected' : ''}>8 deste</option></select></div>
      <div class="setting-grid"><label class="toggle-row">Hızlı el <input id="fast-play" type="checkbox"></label><label class="toggle-row">Hileli mod <input id="cheat-mode" type="checkbox"></label></div>
      <div class="form-actions"><button class="button button-gold" id="create-room">✦ Yeni masa kur</button><button class="button button-quiet" id="toggle-join">＋ Masaya katıl</button></div>
      <div id="join-form" class="form-row" hidden><label class="field-label" for="room-code">Davet kodu</label><div class="form-actions" style="margin-top:0"><input id="room-code" class="field" maxlength="4" placeholder="Örn. A7K2"><button class="button button-quiet" id="join-room">Katıl ↗</button></div></div>
      <p class="note">Hileli mod, masada açıkça işaretlenir ve şanslı koltuk sahibine güçlü başlangıç eli verir.</p>
    </section>
  </div>`;
}

function renderHome() {
  view.innerHTML = homeTemplate();
  view.querySelectorAll('[data-team]').forEach((button) => button.addEventListener('click', () => {
    profile.team = button.dataset.team;
    localStorage.setItem('durak-team', profile.team);
    view.querySelectorAll('[data-team]').forEach((item) => item.classList.toggle('active', item === button));
  }));
  view.querySelector('#toggle-join').addEventListener('click', () => {
    const form = view.querySelector('#join-form');
    form.hidden = !form.hidden;
    if (!form.hidden) view.querySelector('#room-code').focus();
  });
  view.querySelector('#create-room').addEventListener('click', createRoom);
  view.querySelector('#join-room').addEventListener('click', joinRoom);
  view.querySelector('#player-name').addEventListener('input', (event) => {
    profile.name = event.target.value;
    localStorage.setItem('durak-name', profile.name);
    if (profile.name.trim()) event.target.classList.remove('field-invalid');
  });
  view.querySelector('#deck-theme').addEventListener('change', (event) => {
    profile.deckTheme = event.target.value;
    localStorage.setItem('durak-card-theme', profile.deckTheme);
  });
  view.querySelector('#room-code').addEventListener('keydown', (event) => { if (event.key === 'Enter') joinRoom(); });
  const sharedCode = new URLSearchParams(window.location.search).get('oda');
  if (sharedCode) {
    view.querySelector('#room-code').value = sharedCode.toUpperCase();
    view.querySelector('#join-form').hidden = false;
  }
}

function getOptions() {
  const nameInput = view.querySelector('#player-name');
  const name = nameInput?.value.trim() || profile.name.trim();
  if (!name) {
    nameInput?.classList.add('field-invalid');
    nameInput?.focus();
    notify('Lütfen önce ismini gir.');
    return null;
  }
  profile.name = name;
  localStorage.setItem('durak-name', name);
  return {
    name,
    team: profile.team,
    mode: view.querySelector('#mode')?.value || 'classic',
    cardCount: Number(view.querySelector('#card-count')?.value || 36),
    deckTheme: view.querySelector('#deck-theme')?.value || profile.deckTheme,
    fastPlay: Boolean(view.querySelector('#fast-play')?.checked),
    cheatMode: Boolean(view.querySelector('#cheat-mode')?.checked),
    pagonRank: profile.pagonRank,
    playerKey,
  };
}
function createRoom() {
  prepareCardAudio();
  const options = getOptions();
  if (!options) return;
  const button = view.querySelector('#create-room');
  button.disabled = true;
  button.textContent = 'Masa açılıyor...';
  socket.timeout(5000).emit('create', options, (error, result) => {
    if (error || result?.error) {
      notify(result?.error || 'Sunucu masa açma isteğine cevap vermedi.');
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = '✦ Yeni masa kur';
      }
    } else roomCode = result.code;
  });
}
function joinRoom() {
  prepareCardAudio();
  const options = getOptions();
  if (!options) return;
  const code = view.querySelector('#room-code').value.trim().toUpperCase();
  if (code.length !== 4) return notify('Dört karakterli masa kodunu gir.');
  const button = view.querySelector('#join-room');
  button.disabled = true;
  button.textContent = 'Bağlanıyor...';
  socket.timeout(5000).emit('join', { code, name: options.name, team: options.team, pagonRank: profile.pagonRank, playerKey }, (error, result) => {
    if (error || result?.error) {
      notify(result?.error || 'Masa bağlantısına yanıt alınamadı.');
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = 'Katıl ↗';
      }
    } else roomCode = result.code;
  });
}

function playerRows(players, hostId) {
  return players.map((player) => `<div class="player-row"><div class="player-id"><div class="avatar">${esc(player.name.slice(0, 1).toUpperCase())}</div><div><div class="player-name">${esc(player.name)} ${player.id === hostId ? '<span class="muted">· ev sahibi</span>' : ''}</div><div class="player-meta">${player.id === socket.id ? 'Sen' : 'Oyuncu'}</div></div></div><span class="team-pill ${player.team === 'black' ? 'black' : ''}">${player.team === 'gold' ? 'Altın' : 'Gece'}</span></div>`).join('');
}
function renderLobby() {
  if (!lobby) return renderHome();
  const host = lobby.hostId === socket.id;
  const s = lobby.settings;
  const myTeam = lobby.players.find((player) => player.id === socket.id)?.team || profile.team;
  view.innerHTML = `<div class="lobby-layout"><div class="lobby-head"><div><div class="eyebrow">Davetli masa · ${lobby.players.length}/6</div><h1>Oyuncular yerini alıyor</h1></div><button class="button button-quiet" id="leave-room">← Ana menü</button></div>
    <section class="panel lobby-panel"><div class="eyebrow">Masa kodu</div><div class="room-code"><strong>${esc(lobby.code)}</strong><button class="button button-quiet" id="copy-code" title="Davet kodunu kopyala">▣ Kodu kopyala</button><button class="button button-quiet" id="copy-invite" title="Davet bağlantısını kopyala">↗ Davet linki</button></div>
      <div class="field-label">Oyuncular</div><div class="player-list">${playerRows(lobby.players, lobby.hostId)}</div><div class="form-row"><span class="field-label">Takımını seç</span><div class="team-picker"><button class="team-option ${myTeam === 'gold' ? 'active' : ''}" data-team="gold"><span>◆</span>Altın</button><button class="team-option ${myTeam === 'black' ? 'active' : ''}" data-team="black"><span>♣</span>Gece</button></div></div>
      <div class="lobby-controls"><div class="setting-section"><h3>Masa kuralları</h3>${host ? `<label class="select-label" for="lobby-mode">Mod</label><select class="field" id="lobby-mode"><option value="classic" ${s.mode === 'classic' ? 'selected' : ''}>Klasik Durak</option><option value="teams" ${s.mode === 'teams' ? 'selected' : ''}>Takımlı</option><option value="transfer" ${s.mode === 'transfer' ? 'selected' : ''}>Transferli</option></select><label class="select-label" for="lobby-deck">Deste</label><select class="field" id="lobby-deck"><option value="36" ${s.cardCount === 36 ? 'selected' : ''}>36 kart</option><option value="52" ${s.cardCount === 52 ? 'selected' : ''}>52 kart</option></select>` : `<div class="side-stat"><span>Mod</span><b>${modeName(s.mode)}</b></div><div class="side-stat"><span>Deste</span><b>${s.cardCount} kart</b></div>`}</div>
      <div class="setting-section"><h3>Özel kurallar</h3>${host ? `<label class="toggle-row">Hızlı el <input id="lobby-fast" type="checkbox" ${s.fastPlay ? 'checked' : ''}></label><label class="toggle-row">Hileli mod <input id="lobby-cheat" type="checkbox" ${s.cheatMode ? 'checked' : ''}></label>${s.cheatMode ? `<label class="select-label" for="lucky-seat">Şanslı koltuk</label><select class="field" id="lucky-seat">${lobby.players.map((p) => `<option value="${p.id}" ${p.id === s.luckyPlayerId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>` : ''}` : `<div class="side-stat"><span>Hızlı el</span><b>${s.fastPlay ? 'Açık' : 'Kapalı'}</b></div><div class="side-stat"><span>Hileli mod</span><b>${s.cheatMode ? 'Açık' : 'Kapalı'}</b></div>`}</div></div>
      <div class="lobby-footer"><span class="muted" style="font-size:11px">${host ? 'Ayarları sen yönetiyorsun.' : 'Masa sahibinin oyunu başlatması bekleniyor.'}</span>${host ? `<button class="button button-gold" id="start-game" ${lobby.players.length < 2 ? 'disabled' : ''}>Oyunu başlat ↗</button>` : ''}</div>
    </section></div>`;
  view.querySelector('#leave-room').addEventListener('click', returnHome);
  view.querySelector('#copy-code').addEventListener('click', async () => {
    await copyText(lobby.code, 'Davet kodu kopyalandı.');
  });
  view.querySelector('#copy-invite').addEventListener('click', async () => {
    const invite = new URL(window.location.href);
    invite.search = '';
    invite.searchParams.set('oda', lobby.code);
    await copyText(invite.toString(), 'Davet bağlantısı kopyalandı.');
  });
  view.querySelectorAll('[data-team]').forEach((button) => button.addEventListener('click', () => {
    profile.team = button.dataset.team;
    localStorage.setItem('durak-team', profile.team);
    socket.emit('team', { code: roomCode, team: profile.team });
  }));
  if (host) {
    const sendSettings = () => socket.emit('settings', { code: roomCode, settings: {
      mode: view.querySelector('#lobby-mode').value,
      cardCount: Number(view.querySelector('#lobby-deck').value),
      fastPlay: view.querySelector('#lobby-fast').checked,
      cheatMode: view.querySelector('#lobby-cheat').checked,
      luckyPlayerId: view.querySelector('#lucky-seat')?.value || socket.id,
    } });
    ['#lobby-mode', '#lobby-deck', '#lobby-fast', '#lobby-cheat', '#lucky-seat'].forEach((selector) => view.querySelector(selector)?.addEventListener('change', sendSettings));
    view.querySelector('#start-game')?.addEventListener('click', () => socket.emit('start', { code: roomCode }));
  }
}
function modeName(mode) { return ({ classic: 'Klasik Durak', teams: 'Takımlı', transfer: 'Transferli' })[mode] || 'Klasik Durak'; }
function deckThemeMark(theme) { return ({ red: '♠', yellow: '✦', dollar: '$', cyber: '⌘', seven: '7', eight: '8' })[theme] || '♠'; }

function modeName(mode) { return ({ classic: 'Klasik Durak', teams: 'Takımlı', transfer: 'Transferli' })[mode] || 'Klasik Durak'; }
function deckThemeName(theme) { return ({ red: 'Kırmızı', yellow: 'Sarı', dollar: 'Dolar', cyber: 'Cyber', seven: '7 deste', eight: '8 deste' })[theme] || 'Kırmızı'; }
function deckThemeMark(theme) { return ({ red: '♠', yellow: '✦', dollar: '$', cyber: '⌘', seven: '7', eight: '8' })[theme] || '♠'; }

function gameBottomPanelMarkup() {
  const tabs = `<div class="game-panel-tabs" role="tablist"><button class="game-panel-tab ${activeGamePanel === 'chat' ? 'active' : ''}" data-game-panel="chat" role="tab" aria-selected="${activeGamePanel === 'chat'}">Sohbet <span>${chatMessages.length}</span></button><button class="game-panel-tab ${activeGamePanel === 'notifications' ? 'active' : ''}" data-game-panel="notifications" role="tab" aria-selected="${activeGamePanel === 'notifications'}">Bildirimler <span>${gameNotifications.length}</span></button><button class="game-panel-tab ${activeGamePanel === 'stats' ? 'active' : ''}" data-game-panel="stats" role="tab" aria-selected="${activeGamePanel === 'stats'}">İstatistikler</button></div>`;
  if (activeGamePanel === 'notifications') {
    const body = gameNotifications.length
      ? gameNotifications.slice(0, 20).map((item) => `<div class="game-notice-item"><time>${new Date(item.sentAt).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })}</time><span>${esc(item.text)}</span></div>`).join('')
      : '<div class="game-panel-empty">Henüz bildirim yok.</div>';
    return `<section class="game-bottom-panel">${tabs}<div class="game-panel-content game-notifications">${body}</div></section>`;
  }
  if (activeGamePanel === 'stats') {
    const me = game.players.find((player) => player.id === socket.id);
    const body = `<div class="game-stats-grid"><div><small>Oyuncu</small><b>${game.players.length}/6</b></div><div><small>Elindeki kart</small><b>${game.hand.length}</b></div><div><small>Çekme destesi</small><b>${game.drawPileCount}</b></div><div><small>Atılan kart</small><b>${game.discardCount}</b></div><div><small>Vurduğun Pagon</small><b>${me?.pagonCount || 0}</b></div><div><small>Mod</small><b>${modeName(game.settings.mode)}</b></div></div>`;
    return `<section class="game-bottom-panel">${tabs}<div class="game-panel-content">${body}</div></section>`;
  }
  const messages = chatMessages.map((message) => `<div class="chat-message ${message.playerKey === playerKey ? 'mine' : ''}"><b>${esc(message.playerName)}</b><span>${esc(message.text)}</span><time>${new Date(message.sentAt).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })}</time></div>`).join('');
  return `<section class="game-bottom-panel">${tabs}<div class="game-panel-content"><div class="game-chat-log" id="game-chat-log">${messages || '<div class="game-panel-empty">Sohbete ilk mesajı yaz.</div>'}</div><form class="game-chat-form" id="game-chat-form"><input id="game-chat-input" maxlength="200" autocomplete="off" placeholder="Masaya mesaj yaz..." aria-label="Sohbet mesajı"><button class="button button-gold" type="submit">Gönder</button></form></div></section>`;
}

function cardHTML(card, button = false, extra = '') {
  const red = card.suit === 'hearts' || card.suit === 'diamonds';
  const tag = button ? 'button' : 'div';
  return `<${tag} class="playing-card ${red ? 'red' : ''} ${extra}" ${button ? `data-card="${esc(card.id)}"` : ''}><span class="card-corner">${esc(card.rank)}<small>${card.symbol}</small></span><span class="card-suit-center">${card.symbol}</span><span class="card-corner bottom">${esc(card.rank)}<small>${card.symbol}</small></span></${tag}>`;
}
function playerSeatMarkup(players, game) {
  const ownIndex = Math.max(0, players.findIndex((player) => player.id === socket.id));
  const orderedPlayers = [...players.slice(ownIndex), ...players.slice(0, ownIndex)];
  const seatMaps = {
    2: [[50, 58], [50, 1]],
    3: [[50, 58], [30, 1], [70, 1]],
    4: [[50, 58], [15, 58], [25, 1], [75, 1]],
    5: [[50, 58], [15, 58], [15, 1], [50, 1], [85, 1]],
    6: [[50, 58], [15, 58], [15, 1], [50, 1], [85, 1], [85, 58]],
  };
  const seatMap = seatMaps[orderedPlayers.length] || seatMaps[6];
  const deckTheme = game.settings.deckTheme || 'red';
  return orderedPlayers.map((player, slot) => {
    const [x, y] = seatMap[slot];
    const isMe = player.id === socket.id;
    const isAttacker = player.id === game.attackerId;
    const isDefender = player.id === game.defenderId;
    const isActive = player.id === game.currentTurnId;
    const role = isAttacker ? 'Saldıran' : isDefender ? 'Savunan' : player.team === 'gold' ? 'Altın takım' : 'Gece takımı';
    const backs = !isMe && !player.finished
      ? `<div class="opponent-hand" aria-label="${player.count} kapalı kart">${Array.from({ length: Math.min(player.count, 3) }, (_, index) => `<span class="opponent-card-back theme-${deckTheme} ${newlyDealtOpponentIds.has(player.id) ? 'deal-in' : ''}" style="--deal-index:${index}"></span>`).join('')}<small class="opponent-count">${player.count}</small></div>`
      : `<div class="opponent-hand my-hand-count">${isMe ? 'Sen · ' : ''}${player.finished ? 'Elini bitirdi' : `${player.count} kart`}</div>`;
    return `<div class="seat ${isMe ? 'my-seat' : ''} ${isActive ? 'active-turn' : ''} ${isActive && isAttacker ? 'attacker-turn' : ''} ${isActive && isDefender ? 'defender-turn' : ''}" style="--seat-x:${x}%;--seat-y:${y}%"><div class="avatar">${esc(player.name.slice(0, 1).toUpperCase())}</div><div class="seat-details"><div class="seat-label">${esc(player.name)}</div><div class="seat-role">${role}</div></div>${backs}</div>`;
  }).join('');
}
function renderGame() {
  if (!game) return renderHome();
  const deckTheme = game.settings.deckTheme || 'red';
  const me = game.players.find((player) => player.id === socket.id);
  const attacker = game.attackerId === socket.id;
  const defender = game.defenderId === socket.id;
  const activeTurn = game.currentTurnId === socket.id;
  const activeAttacker = activeTurn && attacker;
  const activePlayer = game.players.find((player) => player.id === game.currentTurnId);
  const countdown = game.status === 'countdown';
  const waiting = !attacker && !defender;
  const lastTrick = game.table.length ? [] : (game.lastTrick || []);
  const showingLastTrick = lastTrick.length > 0;
  const visibleTable = game.table.length ? game.table : lastTrick;
  const table = visibleTable.length ? visibleTable.map((pair) => `<div class="card-pair ${showingLastTrick ? 'last-trick' : ''} ${selectedTarget === pair.attack.id ? 'target' : ''}" ${showingLastTrick ? '' : `data-pair="${esc(pair.attack.id)}"`}><div class="paired-card"><span class="card-role">Saldırı</span>${cardHTML(pair.attack, defender && !showingLastTrick, `attack-card ${game.animatingCardIds?.includes(pair.attack.id) ? 'played-in' : ''}`)}</div>${pair.defense ? `<div class="paired-card"><span class="card-role defense-role">Savunma</span>${cardHTML(pair.defense, false, `defense-card ${game.animatingCardIds?.includes(pair.defense.id) ? 'played-in' : ''}`)}</div>` : showingLastTrick ? '' : `<div class="paired-card"><span class="card-role defense-role">Savunma</span><div class="playing-card card-back defense-card"></div></div>`}</div>`).join('') : '<span class="muted" style="font-size:12px">Masa boş · ilk saldırı bekleniyor</span>';
  const seats = playerSeatMarkup(game.players, game);
  let instruction = countdown ? 'İlk hamle için geri sayım.' : !activeTurn ? `${activePlayer?.name || 'Oyuncu'} oynuyor.` : attacker ? 'Saldırı için elinden bir kart seç.' : transferSelection ? 'Aktaracağın saldırıyı ve aynı değerdeki kartını seç.' : 'Savunacağın saldırı kartına, ardından elindeki karta dokun.';
  if (game.status === 'finished') instruction = game.message;
  const allCovered = game.table.length > 0 && game.table.every((pair) => pair.defense);
  view.innerHTML = `<div class="game-topline"><div><div class="eyebrow">${esc(game.code)} · ${modeName(game.settings.mode)}</div><h1>${game.status === 'countdown' ? 'Masa başlıyor' : game.status === 'finished' ? 'El tamamlandı' : 'Kart masası'}</h1></div><div class="game-heading-tools"><div class="game-clock" role="timer"><strong id="turn-time">--</strong><span id="turn-label">${countdown ? 'Başlangıç' : esc(activePlayer?.name || 'Sıra')}</span><div class="timer-track"><i id="turn-progress"></i></div></div><button class="button button-quiet" id="leave-room">✕ Masadan çık</button></div></div>
    <div class="game-layout"><section class="game-table theme-${deckTheme}"><div class="table-rim"></div><div class="opponents" aria-label="Oyuncu yerleşimi">${seats}</div>
      <div class="table-center"><div class="trump-area"><span class="trump-label">Koz · ${game.trumpCard.symbol}</span><div class="trump-stack">${game.drawPileCount > 0 ? `<div class="draw-pile" aria-label="${game.drawPileCount} kapalı kart"><div class="playing-card back theme-${deckTheme}"><span class="deck-mark">${deckThemeMark(deckTheme)}</span></div><b class="draw-count">${game.drawPileCount}</b></div>` : ''}${game.deckCount > 0 ? cardHTML(game.trumpCard, false, 'trump-card') : `<span class="trump-suit-marker">${game.trumpCard.symbol}</span>`}</div><span class="trump-label">${game.drawPileCount > 0 ? `${game.drawPileCount} kapalı kart` : game.deckCount > 0 ? 'Son koz' : 'Deste bitti'}</span></div><div class="table-cards ${showingLastTrick ? 'last-trick-view' : ''}">${showingLastTrick ? '<span class="last-trick-label">Son el</span>' : ''}${table}</div><div class="discard-area"><span class="trump-label">Atılanlar</span><div class="discard-stack" aria-label="${game.discardCount} atılan kart">${game.discardTop ? `${cardHTML(game.discardTop, false, 'discard-top')}<b class="discard-count">${game.discardCount}</b>` : '<span class="discard-empty">0</span>'}</div><span class="discard-label">kart</span></div></div>
      <div class="game-message">${esc(game.message || instruction)}</div><div class="hand-zone"><div class="hand-caption"><span>Elin · ${game.hand.length} kart</span><span>${me?.team === 'gold' ? '◆ Altın takım' : '♣ Gece takımı'}</span></div><div class="hand ${activeAttacker ? 'attacking-turn' : ''}">${game.hand.map((card) => cardHTML(card, game.status === 'playing' && activeTurn && (attacker || defender), `hand-card ${newlyDealtCardIds.has(card.id) ? 'deal-in' : ''}`)).join('')}</div>
      <div class="game-actions">${defender && game.status === 'playing' && game.table.some((pair) => !pair.defense) ? `<button class="button button-danger" id="take-cards">Kartları al</button>` : ''}${defender && game.status === 'playing' && game.settings.mode === 'transfer' && game.table.some((pair) => !pair.defense) ? `<button class="button button-quiet" id="toggle-transfer">${transferSelection ? 'Savunmaya dön' : '↗ Saldırıyı aktar'}</button>` : ''}${attacker && allCovered && game.status === 'playing' ? `<button class="button button-gold" id="finish-trick">Saldırıyı bitir ✓</button>` : ''}${game.status === 'finished' ? `<button class="button button-gold" id="return-home">Yeni masa kur</button>` : ''}</div></div>
    </section><aside class="panel game-sidebar"><h3>Pagon</h3><div class="side-stat"><span>Hedef kart</span><b>${esc(me?.pagonRank || profile.pagonRank)}</b></div><div class="side-stat"><span>Vurulan Pagon</span><b>${me?.pagonCount || 0}</b></div><div class="side-stat"><span>Gerekli koşul</span><b>${game.pagonEligibleId === socket.id ? 'Rakip aldı' : 'Önce kart aldır'}</b></div><div class="side-stat"><span>Deste</span><b>${game.settings.cardCount} kart</b></div><div class="side-stat"><span>Mod</span><b>${modeName(game.settings.mode)}</b></div><div class="side-stat"><span>Iskarta</span><b>${game.discardCount}</b></div><div class="side-players"><h3>Oyuncular</h3>${game.players.map((p) => `<div class="side-player"><span>${esc(p.name)}${p.id === socket.id ? ' · sen' : ''}</span><small>${p.finished ? 'Bitti' : `${p.count} kart`}</small></div>`).join('')}</div><div class="game-status">${esc(instruction)}${game.settings.cheatMode ? '<br><span style="color:var(--gold)">Hileli mod açık</span>' : ''}</div>${game.lastPagonHit ? `<div class="game-status">Son Pagon: ${esc(game.lastPagonHit.playerName)} ${esc(game.lastPagonHit.rank)} vurdu · sıradaki ${esc(game.lastPagonHit.nextRank)}</div>` : ''}</aside></div>`;
  view.insertAdjacentHTML('beforeend', gameBottomPanelMarkup());
  const chatLog = view.querySelector('#game-chat-log');
  if (chatLog) chatLog.scrollTop = chatLog.scrollHeight;
  view.querySelectorAll('[data-game-panel]').forEach((button) => button.addEventListener('click', () => {
    activeGamePanel = button.dataset.gamePanel;
    renderGame();
  }));
  view.querySelector('#game-chat-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const input = view.querySelector('#game-chat-input');
    const text = input.value.trim();
    if (!text) return;
    socket.emit('chat:send', { code: roomCode, text });
    input.value = '';
    input.focus();
  });
  fitHandCards();
  updateTurnClock();
  view.querySelector('#leave-room')?.addEventListener('click', returnHome);
  view.querySelector('#return-home')?.addEventListener('click', returnHome);
  view.querySelector('#take-cards')?.addEventListener('click', () => sendAction({ type: 'take' }));
  view.querySelector('#finish-trick')?.addEventListener('click', () => sendAction({ type: 'finish' }));
  view.querySelector('#toggle-transfer')?.addEventListener('click', () => {
    transferSelection = !transferSelection;
    renderGame();
  });
  view.querySelectorAll('.hand-card').forEach((button) => {
    button.addEventListener('pointerdown', startCardDrag);
    button.addEventListener('pointermove', moveCardDrag);
    button.addEventListener('pointerup', finishCardDrag);
    button.addEventListener('pointercancel', cancelCardDrag);
    button.addEventListener('click', () => {
      if (suppressCardClick) {
        suppressCardClick = false;
        return;
      }
      if (!activeTurn) return notify('Sıra sende değil.');
      const cardId = button.dataset.card;
      if (attacker) sendAction({ type: 'attack', cardId });
      else if (defender && selectedTarget) sendAction({ type: transferSelection ? 'transfer' : 'defend', cardId, targetId: selectedTarget });
      else if (defender) notify('Önce savunacağın saldırı kartını seç.');
    });
  });
  view.querySelectorAll('[data-pair]').forEach((pair) => pair.addEventListener('click', () => {
    if (!defender || game.status !== 'playing') return;
    const id = pair.dataset.pair;
    if (game.table.some((item) => item.attack.id === id && !item.defense)) {
      selectedTarget = id;
      renderGame();
    }
  }));
}
function updateTurnClock() {
  const timer = document.querySelector('#turn-time');
  const label = document.querySelector('#turn-label');
  const progress = document.querySelector('#turn-progress');
  if (!timer || !game) return;
  const isCountdown = game.status === 'countdown';
  const duration = isCountdown ? 4000 : game.turnDurationMs || 30000;
  const deadline = isCountdown ? game.countdownEndsAt : game.turnEndsAt;
  const remaining = game.status === 'finished' ? 0 : Math.max(0, (deadline || Date.now()) - Date.now());
  timer.textContent = String(Math.ceil(remaining / 1000)).padStart(2, '0');
  if (label) label.textContent = isCountdown ? 'Başlangıç' : game.status === 'finished' ? 'El bitti' : game.currentTurnId === socket.id ? 'Senin sıran' : `${game.players.find((player) => player.id === game.currentTurnId)?.name || 'Oyuncu'} oynuyor`;
  if (progress) progress.style.transform = `scaleX(${Math.max(0, Math.min(1, remaining / duration))})`;
  timer.classList.toggle('urgent', !isCountdown && game.status === 'playing' && remaining <= 5000);
  if (!isCountdown && game.status === 'playing' && remaining > 0 && remaining <= duration / 2 && lastHalfBeepDeadline !== deadline) {
    lastHalfBeepDeadline = deadline;
    playSignalSound('timer');
  }
}
window.setInterval(updateTurnClock, 200);
function fitHandCards() {
  const hand = view.querySelector('.hand');
  const cards = hand?.querySelectorAll('.hand-card');
  if (!hand || !cards?.length) return;
  if (cards.length === 1) {
    hand.style.setProperty('--hand-card-overlap', '0px');
    return;
  }
  const cardWidth = cards[0].getBoundingClientRect().width;
  const availableWidth = hand.clientWidth - 6;
  const step = Math.min(cardWidth * 0.52, (availableWidth - cardWidth) / (cards.length - 1));
  hand.style.setProperty('--hand-card-overlap', `${-(cardWidth - Math.max(2, step))}px`);
}
function startCardDrag(event) {
  if (event.button !== 0 || !game || game.status !== 'playing') return;
  if (game.currentTurnId !== socket.id || game.attackerId !== socket.id && game.defenderId !== socket.id) return;
  const card = event.currentTarget;
  activeCardDrag = { card, cardId: card.dataset.card, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, moved: false };
  card.setPointerCapture(event.pointerId);
}
function moveCardDrag(event) {
  if (!activeCardDrag || activeCardDrag.pointerId !== event.pointerId) return;
  const deltaX = event.clientX - activeCardDrag.startX;
  const deltaY = event.clientY - activeCardDrag.startY;
  if (!activeCardDrag.moved && Math.hypot(deltaX, deltaY) < 9) return;
  event.preventDefault();
  activeCardDrag.moved = true;
  activeCardDrag.card.classList.add('dragging');
  activeCardDrag.card.style.setProperty('--drag-x', `${deltaX}px`);
  activeCardDrag.card.style.setProperty('--drag-y', `${deltaY}px`);
  document.querySelectorAll('.drop-hover').forEach((node) => node.classList.remove('drop-hover'));
  const target = document.elementFromPoint(event.clientX, event.clientY);
  const pair = target?.closest('.card-pair[data-pair]');
  const table = target?.closest('.table-cards');
  if (game.defenderId === socket.id && pair && game.table.some((item) => item.attack.id === pair.dataset.pair && !item.defense)) pair.classList.add('drop-hover');
  else if (game.attackerId === socket.id && table && !game.lastTrick?.length) table.classList.add('drop-hover');
}
function finishCardDrag(event) {
  if (!activeCardDrag || activeCardDrag.pointerId !== event.pointerId) return;
  const drag = activeCardDrag;
  activeCardDrag = null;
  drag.card.classList.remove('dragging');
  drag.card.style.removeProperty('--drag-x');
  drag.card.style.removeProperty('--drag-y');
  document.querySelectorAll('.drop-hover').forEach((node) => node.classList.remove('drop-hover'));
  if (!drag.moved) return;
  suppressCardClick = true;
  setTimeout(() => { suppressCardClick = false; }, 250);
  const target = document.elementFromPoint(event.clientX, event.clientY);
  const pair = target?.closest('.card-pair[data-pair]');
  const table = target?.closest('.table-cards');
  if (game.attackerId === socket.id && table && !game.lastTrick?.length) sendAction({ type: 'attack', cardId: drag.cardId });
  else if (game.defenderId === socket.id && pair) {
    const pairId = pair.dataset.pair;
    if (game.table.some((item) => item.attack.id === pairId && !item.defense)) sendAction({ type: transferSelection ? 'transfer' : 'defend', cardId: drag.cardId, targetId: pairId });
  } else notify('Kartı masadaki uygun hedefin üzerine bırak.');
}
function cancelCardDrag() {
  if (!activeCardDrag) return;
  activeCardDrag.card.classList.remove('dragging');
  activeCardDrag.card.style.removeProperty('--drag-x');
  activeCardDrag.card.style.removeProperty('--drag-y');
  activeCardDrag = null;
  document.querySelectorAll('.drop-hover').forEach((node) => node.classList.remove('drop-hover'));
}
window.addEventListener('resize', fitHandCards);
function sendAction(action) { prepareCardAudio(); socket.emit('action', { code: roomCode, action }); selectedTarget = ''; }
function returnHome() {
  if (roomCode) socket.emit('leave', { code: roomCode });
  roomCode = '';
  sessionStorage.removeItem('durak-room-code');
  lobby = null;
  game = null;
  selectedTarget = '';
  transferSelection = false;
  renderHome();
}

renderHome();
