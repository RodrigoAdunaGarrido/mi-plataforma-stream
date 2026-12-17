const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const tmi = require('tmi.js');

// Intentar cargar tiktok-live-connector (opcional si aún no lo instalas)
let WebcastPushConnection = null;
try {
    ({ WebcastPushConnection } = require('tiktok-live-connector'));
} catch (e) {
    console.log('ℹ️ tiktok-live-connector no instalado todavía. Ejecuta: npm install tiktok-live-connector');
}

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================
// ESTADO DE LA PLATAFORMA (Ruleta y Conexiones)
// ============================================================
let wheelOptions = [
    { text: 'Tomar agua', color: '#FF595E' },
    { text: 'Saludo VIP', color: '#FFCA3A' },
    { text: 'Sin hablar 1 min', color: '#8AC926' },
    { text: 'Cambiar de juego', color: '#1982C4' },
    { text: 'Elegir canción', color: '#6A4C93' },
    { text: '¡Nada!', color: '#333333' }
];
let wheelCommand = '!ruleta';

// Clientes activos
let twitchClient = null;
let tiktokClient = null;

// Estado visible en panel.html
const connectionStatus = {
    twitch: { connected: false, channel: '' },
    tiktok: { connected: false, channel: '' },
    youtube_h: { connected: false, channel: '' },
    youtube_v: { connected: false, channel: '' },
    kick: { connected: false, channel: '' }
};

function emitStatus() {
    io.emit('connections_status', connectionStatus);
}

// Función central: procesa mensajes de CUALQUIER plataforma
function handleIncomingMessage({ user, message, platform, color }) {
    const text = (message || '').trim();
    if (!text) return;

    // 1. Enviar al chat unificado en OBS
    io.emit('chat_message', {
        user: user || 'Usuario',
        message: text,
        platform: platform || 'twitch',
        color: color || '#ffffff'
    });

    // 2. Comprobar si el mensaje es el comando de la ruleta
    if (wheelCommand && text.toLowerCase() === wheelCommand.toLowerCase()) {
        console.log(`🎡 ¡${user} activó la ruleta (${wheelCommand}) desde ${platform}!`);
        io.emit('spin_wheel', {
            user: user || 'Espectador',
            command: wheelCommand,
            platform: platform || 'twitch'
        });
    }
}

// ============================================================
// CONECTAR / DESCONECTAR TWITCH (tmi.js)
// ============================================================
async function connectTwitch(channelName) {
    const clean = (channelName || '').toLowerCase().replace('@', '').trim();
    if (!clean) return;

    if (twitchClient) {
        try { await twitchClient.disconnect(); } catch (e) {}
        twitchClient = null;
    }

    twitchClient = new tmi.Client({ channels: [clean] });

    twitchClient.on('message', (channel, tags, message, self) => {
        if (self) return;
        handleIncomingMessage({
            user: tags['display-name'] || tags.username,
            message: message,
            platform: 'twitch',
            color: tags.color || '#9146FF'
        });
    });

    try {
        await twitchClient.connect();
        connectionStatus.twitch = { connected: true, channel: clean };
        console.log(`🟣 Conectado a Twitch: #${clean}`);
    } catch (err) {
        connectionStatus.twitch = { connected: false, channel: '' };
        console.error('Error conectando a Twitch:', err.message);
    }
    emitStatus();
}

async function disconnectTwitch() {
    if (twitchClient) {
        try { await twitchClient.disconnect(); } catch (e) {}
        twitchClient = null;
    }
    connectionStatus.twitch = { connected: false, channel: '' };
    emitStatus();
}

// ============================================================
// CONECTAR / DESCONECTAR TIKTOK (tiktok-live-connector)
// ============================================================
async function connectTikTok(username) {
    const clean = (username || '').replace('@', '').trim();
    if (!clean || !WebcastPushConnection) return;

    if (tiktokClient) {
        try { tiktokClient.disconnect(); } catch (e) {}
        tiktokClient = null;
    }

    tiktokClient = new WebcastPushConnection(clean);

    tiktokClient.on('chat', (data) => {
        handleIncomingMessage({
            user: data.nickname || data.uniqueId,
            message: data.comment,
            platform: 'tiktok',
            color: '#00f2ea'
        });
    });

    // También dispara alerta cuando alguien manda un regalo en TikTok
    tiktokClient.on('gift', (data) => {
        if (data.giftType === 1 && !data.repeatEnd) return;
        io.emit('new_alert', {
            user: data.nickname || data.uniqueId,
            reward: `Regalo: ${data.giftName}`,
            message: `Envió x${data.repeatCount}`,
            image: data.giftPictureUrl || 'https://media.giphy.com/media/111ebonMs90YLu/giphy.gif',
            duration: 5000,
            platform: 'tiktok'
        });
    });

    try {
        await tiktokClient.connect();
        connectionStatus.tiktok = { connected: true, channel: clean };
        console.log(`🎵 Conectado a TikTok Live: @${clean}`);
    } catch (err) {
        connectionStatus.tiktok = { connected: false, channel: '' };
        console.error('Error conectando a TikTok (¿está en vivo el canal?):', err.message);
    }
    emitStatus();
}

function disconnectTikTok() {
    if (tiktokClient) {
        try { tiktokClient.disconnect(); } catch (e) {}
        tiktokClient = null;
    }
    connectionStatus.tiktok = { connected: false, channel: '' };
    emitStatus();
}

// ============================================================
// WEBHOOKS (Para Streamer.bot, Haunter YT, Kick y apps externas)
// ============================================================

// 1. Alertas: /api/alert?user=Juan&reward=Hidratarse&platform=youtube_h
app.get('/api/alert', (req, res) => {
    const alertData = {
        user: req.query.user || 'Alguien',
        reward: req.query.reward || 'Canje de puntos',
        message: req.query.message || '',
        image: req.query.image || 'https://media.giphy.com/media/111ebonMs90YLu/giphy.gif',
        duration: Number(req.query.duration) || 5000,
        platform: req.query.platform || 'youtube_h'
    };
    io.emit('new_alert', alertData);
    res.json({ ok: true, enviada: alertData });
});

// 2. Chat unificado: /api/chat?user=Ana&message=Hola&platform=youtube_v
app.get('/api/chat', (req, res) => {
    handleIncomingMessage({
        user: req.query.user || 'Usuario',
        message: req.query.message || '',
        platform: req.query.platform || 'twitch',
        color: req.query.color || '#ffffff'
    });
    res.json({ ok: true });
});

// 3. Girar ruleta: /api/wheel/spin?user=Juan&platform=youtube_h
app.get('/api/wheel/spin', (req, res) => {
    const spinData = {
        user: req.query.user || 'Espectador',
        command: req.query.command || wheelCommand,
        platform: req.query.platform || 'youtube_h'
    };
    io.emit('spin_wheel', spinData);
    res.json({ ok: true, giro: spinData });
});

// ============================================================
// WEBSOCKETS (Comunicación con panel.html y OBS)
// ============================================================
io.on('connection', (socket) => {
    socket.emit('wheel_config', wheelOptions);
    socket.emit('wheel_command', wheelCommand);
    socket.emit('connections_status', connectionStatus);

    // Conectar / desconectar plataformas desde panel.html
    socket.on('connect_twitch', (channel) => connectTwitch(channel));
    socket.on('disconnect_twitch', () => disconnectTwitch());

    socket.on('connect_tiktok', (username) => connectTikTok(username));
    socket.on('disconnect_tiktok', () => disconnectTikTok());

    // Guardar estado de YouTube (H/V) y Kick (listos para OAuth o Webhook)
    socket.on('toggle_external_platform', ({ platform, channel, connected }) => {
        if (connectionStatus[platform]) {
            connectionStatus[platform] = { connected, channel: channel || '' };
            emitStatus();
        }
    });

    // Actualizar premios y comando de la ruleta
    socket.on('update_wheel_config', (newOptions) => {
        if (Array.isArray(newOptions) && newOptions.length >= 2) {
            wheelOptions = newOptions;
            io.emit('wheel_config', wheelOptions);
        }
    });

    socket.on('update_wheel_command', (newCommand) => {
        if (typeof newCommand === 'string' && newCommand.trim() !== '') {
            wheelCommand = newCommand.trim();
            io.emit('wheel_command', wheelCommand);
            console.log(`⚙️ Comando de ruleta actualizado a: ${wheelCommand}`);
        }
    });

    // Botones de prueba manual
    socket.on('test_chat', (data) => handleIncomingMessage(data));
    socket.on('test_alert', (data) => io.emit('new_alert', data));
    socket.on('test_spin', (data) => io.emit('spin_wheel', data));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`🚀 Servidor listo en el puerto ${PORT}`);
    if (!process.env.PORT) {
        console.log(`📺 Panel de control:   http://localhost:${PORT}/panel.html`);
        console.log(`💬 Chat Vertical:      http://localhost:${PORT}/chat.html?layout=vertical`);
        console.log(`➡️ Chat Horizontal:    http://localhost:${PORT}/chat.html?layout=horizontal`);
        console.log(`🔔 Alertas:            http://localhost:${PORT}/alerts.html`);
        console.log(`🎡 Ruleta:             http://localhost:${PORT}/wheel.html`);
    }
});