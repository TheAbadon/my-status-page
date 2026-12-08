const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

if (!ADMIN_PASSWORD) {
    console.error('Thiếu ADMIN_PASSWORD trong file .env.');
    console.error('Hãy sao chép .env.example thành .env và đặt mật khẩu mạnh.');
    process.exit(1);
}

app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});
app.use(express.static(path.join(__dirname, 'public')));

const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'status.json');
const AUTH_COOKIE = 'admin_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const VALID_STATUSES = new Set(['free', 'busy', 'away']);
const DEFAULT_PUBLIC_FIELD_KEYS = new Set([
    'avatar', 'website', 'github', 'facebook', 'linkedin', 'instagram', 'twitter',
    'countdownEvent', 'countdownDate'
]);

const sessions = new Map();
const loginAttempts = new Map();

const currentYear = new Date().getFullYear();
const firstDayOfYear = `${currentYear}-01-01`;
const nextNewYear = `${currentYear + 1}-01-01 00:00:00`;
const defaultData = {
    name: 'Tên của bạn',
    role: 'Trang trạng thái cá nhân',
    status: 'free',
    autoStatus: false,
    busyStart: 7,
    busyEnd: 17,
    autoBusyStatus: 'busy',
    autoFreeStatus: 'free',
    typewriterEnabled: true,
    typewriterSpeed: 80,
    language: 'vi',
    diary: '',
    diaryPublic: false,
    progressStartDate: firstDayOfYear,
    clickSoundEnabled: true,
    fields: [
        { key: 'birthday', label: 'Ngày sinh', value: '', isPublic: false },
        { key: 'email', label: 'Email', value: '', isPublic: false },
        { key: 'phone', label: 'Số điện thoại', value: '', isPublic: false },
        { key: 'location', label: 'Địa điểm', value: '', isPublic: false },
        { key: 'avatar', label: 'Ảnh đại diện', value: '/images/avatar.jpg', isPublic: true },
        { key: 'github', label: 'GitHub', value: '', isPublic: true },
        { key: 'facebook', label: 'Facebook', value: '', isPublic: true },
        { key: 'countdownEvent', label: 'Tên sự kiện đếm ngược', value: 'Năm mới', isPublic: true },
        { key: 'countdownDate', label: 'Thời điểm sự kiện', value: nextNewYear, isPublic: true },
        { key: 'discord_id', label: 'Discord ID', value: '', isPublic: false },
    ],
    updatedAt: new Date().toISOString()
};

function cloneDefaultData() {
    return JSON.parse(JSON.stringify(defaultData));
}

function readData() {
    try {
        if (!fs.existsSync(DATA_FILE)) {
            fs.mkdirSync(DATA_DIR, { recursive: true });
            writeData(cloneDefaultData());
            return cloneDefaultData();
        }
        const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : cloneDefaultData();
    } catch (error) {
        console.error('Không đọc được data/status.json; đang dùng dữ liệu mặc định.', error.message);
        return cloneDefaultData();
    }
}

function writeData(data) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    data.updatedAt = new Date().toISOString();
    const tempFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempFile, DATA_FILE);
}

function boundedString(value, fallback = '', maxLength = 500) {
    return typeof value === 'string' ? value.slice(0, maxLength) : fallback;
}

function boundedInteger(value, fallback, min, max) {
    return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function normalizeFields(fields) {
    if (!Array.isArray(fields)) return [];
    return fields.slice(0, 40).map((field) => {
        const source = field && typeof field === 'object' && !Array.isArray(field) ? field : {};
        const key = boundedString(source.key, '', 80).trim();
        return {
            key,
            label: boundedString(source.label, '', 100).trim(),
            value: boundedString(String(source.value ?? ''), '', 500).trim(),
            display: boundedString(String(source.display ?? ''), '', 300).trim(),
            isPublic: typeof source.isPublic === 'boolean'
                ? source.isPublic
                : DEFAULT_PUBLIC_FIELD_KEYS.has(key)
        };
    }).filter((field) => field.key && field.label);
}

function getCurrentStatus(data) {
    let status = VALID_STATUSES.has(data.status) ? data.status : 'free';
    if (data.autoStatus === true) {
        const hour = new Date().getHours();
        const start = boundedInteger(data.busyStart, 7, 0, 23);
        const end = boundedInteger(data.busyEnd, 17, 0, 23);
        const inBusyHours = start === end
            ? false
            : start < end
                ? hour >= start && hour < end
                : hour >= start || hour < end;
        const selected = inBusyHours ? data.autoBusyStatus : data.autoFreeStatus;
        status = VALID_STATUSES.has(selected) ? selected : (inBusyHours ? 'busy' : 'free');
    }
    return status;
}

function toPublicData(data) {
    const fields = normalizeFields(data.fields)
        .filter((field) => field.isPublic)
        .map(({ isPublic, ...field }) => field);

    return {
        name: boundedString(data.name, '', 100),
        role: boundedString(data.role, '', 120),
        status: getCurrentStatus(data),
        typewriterEnabled: data.typewriterEnabled !== false,
        typewriterSpeed: boundedInteger(data.typewriterSpeed, 80, 20, 500),
        language: data.language === 'en' ? 'en' : 'vi',
        diary: data.diaryPublic === true ? boundedString(data.diary, '', 2000) : '',
        progressStartDate: boundedString(data.progressStartDate, firstDayOfYear, 20),
        clickSoundEnabled: data.clickSoundEnabled !== false,
        fields,
        updatedAt: boundedString(data.updatedAt, '', 40)
    };
}

function toAdminData(data) {
    return {
        name: boundedString(data.name, '', 100),
        role: boundedString(data.role, '', 120),
        status: VALID_STATUSES.has(data.status) ? data.status : 'free',
        autoStatus: data.autoStatus === true,
        busyStart: boundedInteger(data.busyStart, 7, 0, 23),
        busyEnd: boundedInteger(data.busyEnd, 17, 0, 23),
        autoBusyStatus: VALID_STATUSES.has(data.autoBusyStatus) ? data.autoBusyStatus : 'busy',
        autoFreeStatus: VALID_STATUSES.has(data.autoFreeStatus) ? data.autoFreeStatus : 'free',
        typewriterEnabled: data.typewriterEnabled !== false,
        typewriterSpeed: boundedInteger(data.typewriterSpeed, 80, 20, 500),
        language: data.language === 'en' ? 'en' : 'vi',
        diary: boundedString(data.diary, '', 2000),
        diaryPublic: data.diaryPublic === true,
        progressStartDate: boundedString(data.progressStartDate, firstDayOfYear, 20),
        clickSoundEnabled: data.clickSoundEnabled !== false,
        fields: normalizeFields(data.fields),
        updatedAt: boundedString(data.updatedAt, '', 40)
    };
}

function readCookie(req, name) {
    const prefix = `${name}=`;
    const entry = (req.headers.cookie || '').split(';').map((part) => part.trim())
        .find((part) => part.startsWith(prefix));
    return entry ? entry.slice(prefix.length) : '';
}

function hasValidSession(req) {
    const token = readCookie(req, AUTH_COOKIE);
    const expiresAt = sessions.get(token);
    if (!token || !expiresAt) return false;
    if (expiresAt <= Date.now()) {
        sessions.delete(token);
        return false;
    }
    return true;
}

function setSessionCookie(res, token) {
    const attributes = [
        `${AUTH_COOKIE}=${token}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Strict',
        `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
    ];
    if (process.env.NODE_ENV === 'production') attributes.push('Secure');
    res.setHeader('Set-Cookie', attributes.join('; '));
}

function clearSessionCookie(res) {
    const attributes = [`${AUTH_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
    if (process.env.NODE_ENV === 'production') attributes.push('Secure');
    res.setHeader('Set-Cookie', attributes.join('; '));
}

function passwordsMatch(password) {
    if (typeof password !== 'string') return false;
    const actual = crypto.createHash('sha256').update(password).digest();
    const expected = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
    return crypto.timingSafeEqual(actual, expected);
}

function validateUpdate(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Dữ liệu gửi lên không hợp lệ.';

    const textLimits = { name: 100, role: 120, language: 2, diary: 2000, progressStartDate: 20 };
    for (const [key, limit] of Object.entries(textLimits)) {
        if (body[key] !== undefined && (typeof body[key] !== 'string' || body[key].length > limit)) {
            return `Trường ${key} không hợp lệ.`;
        }
    }
    if (body.status !== undefined && !VALID_STATUSES.has(body.status)) return 'Trạng thái không hợp lệ.';
    if (body.language !== undefined && !['vi', 'en'].includes(body.language)) return 'Ngôn ngữ không hợp lệ.';
    if (body.progressStartDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.progressStartDate)) {
        return 'Ngày bắt đầu phải theo dạng YYYY-MM-DD.';
    }

    for (const key of ['autoStatus', 'typewriterEnabled', 'clickSoundEnabled', 'diaryPublic']) {
        if (body[key] !== undefined && typeof body[key] !== 'boolean') return `Trường ${key} không hợp lệ.`;
    }
    for (const key of ['busyStart', 'busyEnd']) {
        if (body[key] !== undefined && (!Number.isInteger(body[key]) || body[key] < 0 || body[key] > 23)) {
            return `Trường ${key} phải là giờ từ 0 đến 23.`;
        }
    }
    if (body.typewriterSpeed !== undefined &&
        (!Number.isInteger(body.typewriterSpeed) || body.typewriterSpeed < 20 || body.typewriterSpeed > 500)) {
        return 'Tốc độ gõ phải từ 20 đến 500 ms.';
    }
    for (const key of ['autoBusyStatus', 'autoFreeStatus']) {
        if (body[key] !== undefined && !VALID_STATUSES.has(body[key])) return `Trường ${key} không hợp lệ.`;
    }

    if (body.fields !== undefined) {
        if (!Array.isArray(body.fields) || body.fields.length > 40) return 'Danh sách thông tin không hợp lệ.';
        for (const field of body.fields) {
            if (!field || typeof field !== 'object' || Array.isArray(field)) return 'Một trường thông tin không hợp lệ.';
            for (const [key, limit] of Object.entries({ key: 80, label: 100, value: 500, display: 300 })) {
                if (field[key] !== undefined && (typeof field[key] !== 'string' || field[key].length > limit)) {
                    return `Giá trị ${key} của thông tin không hợp lệ.`;
                }
            }
            if (field.isPublic !== undefined && typeof field.isPublic !== 'boolean') {
                return 'Cài đặt công khai của thông tin không hợp lệ.';
            }
        }
    }
    return null;
}

app.get('/api/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(toPublicData(readData()));
});

app.get('/api/admin/status', (req, res) => {
    if (!hasValidSession(req)) return res.status(401).json({ error: 'Unauthorized' });
    res.setHeader('Cache-Control', 'no-store');
    res.json(toAdminData(readData()));
});

app.put('/api/status', (req, res) => {
    if (!hasValidSession(req)) return res.status(401).json({ error: 'Unauthorized' });
    const validationError = validateUpdate(req.body);
    if (validationError) return res.status(400).json({ error: validationError });

    const data = readData();
    const editableKeys = [
        'name', 'role', 'status', 'autoStatus', 'busyStart', 'busyEnd', 'autoBusyStatus',
        'autoFreeStatus', 'typewriterEnabled', 'typewriterSpeed', 'language', 'diary',
        'diaryPublic', 'progressStartDate', 'clickSoundEnabled'
    ];
    for (const key of editableKeys) {
        if (req.body[key] !== undefined) data[key] = req.body[key];
    }
    if (req.body.fields !== undefined) data.fields = normalizeFields(req.body.fields);

    writeData(data);
    res.json({ success: true });
});

app.post('/api/auth', (req, res) => {
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let attempts = loginAttempts.get(ip);
    if (!attempts || attempts.resetAt <= now) {
        attempts = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    }
    if (attempts.count >= MAX_LOGIN_ATTEMPTS) {
        res.setHeader('Retry-After', Math.ceil((attempts.resetAt - now) / 1000));
        return res.status(429).json({ error: 'Bạn thử sai quá nhiều lần. Hãy đợi 15 phút rồi thử lại.' });
    }

    if (passwordsMatch(req.body?.password)) {
        loginAttempts.delete(ip);
        for (const [token, expiresAt] of sessions) {
            if (expiresAt <= now) sessions.delete(token);
        }
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(token, now + SESSION_TTL_MS);
        setSessionCookie(res, token);
        return res.json({ success: true });
    }

    attempts.count += 1;
    loginAttempts.set(ip, attempts);
    if (loginAttempts.size > 5000) {
        for (const [address, record] of loginAttempts) {
            if (record.resetAt <= now) loginAttempts.delete(address);
        }
    }
    return res.status(401).json({ error: 'Sai mật khẩu.' });
});

app.get('/api/auth', (req, res) => {
    if (hasValidSession(req)) return res.json({ valid: true });
    clearSessionCookie(res);
    return res.status(401).json({ valid: false });
});

app.post('/api/logout', (req, res) => {
    sessions.delete(readCookie(req, AUTH_COOKIE));
    clearSessionCookie(res);
    res.status(204).end();
});

app.get('/about', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'about.html'));
});

app.get('/music', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'music.html'));
});

app.use((req, res) => {
    if (req.path.startsWith('/api')) return res.status(404).json({ error: 'Not found' });
    if (req.method !== 'GET') return res.status(404).send('Not found');
    if (req.path === '/admin' || req.path === '/admin.html') {
        return res.sendFile(path.join(__dirname, 'public', 'admin.html'));
    }
    return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
    console.log(`Trang trạng thái đang chạy tại http://localhost:${PORT}`);
});
