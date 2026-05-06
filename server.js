require('dotenv').config();
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const path = require('path');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const { db, initDb, run, get, all } = require('./database');

const fs = require('fs');
const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ credentials: true, origin: true }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));
app.use('/uploads', express.static('public/uploads'));

app.use(session({
  secret: process.env.SESSION_SECRET || 'secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000, httpOnly: true }
}));

app.use(async (req, res, next) => {
  if (req.session.userId) {
    req.user = await get('SELECT id, username, email, display_name, avatar_color FROM users WHERE id = ?', [req.session.userId]);
  }
  next();
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, email, password, displayName } = req.body;
    const existing = await get('SELECT * FROM users WHERE username = ? OR email = ?', [username, email]);
    if (existing) return res.status(400).json({ error: 'Username or email already exists' });
    const hashed = await bcrypt.hash(password, 10);
    const id = uuidv4();
    const colors = ['bg-purple-500', 'bg-blue-500', 'bg-green-500', 'bg-red-500', 'bg-yellow-500', 'bg-pink-500', 'bg-indigo-500', 'bg-teal-500'];
    const avatarColor = colors[Math.floor(Math.random() * colors.length)];
    await run('INSERT INTO users (id, username, email, password, display_name, avatar_color) VALUES (?, ?, ?, ?, ?, ?)', [
      id, username, email, hashed, displayName || username, avatarColor
    ]);
    const user = await get('SELECT id, username, email, display_name, avatar_color FROM users WHERE id = ?', [id]);
    req.session.userId = user.id;
    req.user = user;
    res.json({ success: true, user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const user = await get('SELECT * FROM users WHERE username = ? OR email = ?', [username, username]);
    if (!user) return res.status(401).json({ error: 'Invalid credentials' });
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' });
    const safeUser = { id: user.id, username: user.username, email: user.email, display_name: user.display_name, avatar_color: user.avatar_color };
    req.session.userId = safeUser.id;
    req.user = safeUser;
    res.json({ success: true, user: safeUser });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', (req, res) => {
  res.json(req.user || null);
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

function ensureAuth(req, res, next) {
  if (req.user) return next();
  res.status(401).json({ error: 'Unauthorized' });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'public/uploads/'),
  filename: (req, file, cb) => cb(null, `${uuidv4()}${path.extname(file.originalname)}`)
});
const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('video/')) cb(null, true);
    else cb(new Error('Only video files are allowed'));
  }
});

app.post('/api/videos', ensureAuth, upload.single('video'), async (req, res) => {
  try {
    const { title, description, commentsEnabled } = req.body;
    const id = uuidv4();
    await run('INSERT INTO videos (id, user_id, title, description, file_path, comments_enabled) VALUES (?, ?, ?, ?, ?, ?)', [
      id, req.user.id, title || 'Untitled', description || '', req.file.path.replace(/public[\/\\]/, '').replace(/\\/g, '/'), commentsEnabled !== 'false' ? 1 : 0
    ]);
    res.json({ id, success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/videos/random', async (req, res) => {
  try {
    const userId = req.session.userId || null;
    const videos = await all(`
      SELECT v.*, u.display_name as author_name, u.avatar_color as author_avatar,
        (SELECT COUNT(*) FROM likes WHERE video_id = v.id) as like_count,
        (SELECT COUNT(*) FROM comments WHERE video_id = v.id) as comment_count,
        ${userId ? `(SELECT COUNT(*) FROM likes WHERE video_id = v.id AND user_id = '${userId}') as user_liked` : `0 as user_liked`}
      FROM videos v
      JOIN users u ON v.user_id = u.id
      ORDER BY RANDOM()
      LIMIT 20
    `);
    res.json(videos);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/videos/:id', async (req, res) => {
  try {
    const userId = req.session.userId || null;
    const video = await get(`
      SELECT v.*, u.display_name as author_name, u.avatar_color as author_avatar,
        (SELECT COUNT(*) FROM likes WHERE video_id = v.id) as like_count,
        (SELECT COUNT(*) FROM comments WHERE video_id = v.id) as comment_count,
        ${userId ? `(SELECT COUNT(*) FROM likes WHERE video_id = v.id AND user_id = '${userId}') as user_liked` : `0 as user_liked`}
      FROM videos v
      JOIN users u ON v.user_id = u.id
      WHERE v.id = ?
    `, [req.params.id]);
    if (!video) return res.status(404).json({ error: 'Video not found' });
    await run('UPDATE videos SET views = views + 1 WHERE id = ?', [req.params.id]);
    res.json(video);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/videos/:id/like', ensureAuth, async (req, res) => {
  try {
    const existing = await get('SELECT * FROM likes WHERE user_id = ? AND video_id = ?', [req.user.id, req.params.id]);
    if (existing) {
      await run('DELETE FROM likes WHERE id = ?', [existing.id]);
      res.json({ liked: false });
    } else {
      await run('INSERT INTO likes (id, user_id, video_id) VALUES (?, ?, ?)', [uuidv4(), req.user.id, req.params.id]);
      res.json({ liked: true });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/videos/:id/comments', ensureAuth, async (req, res) => {
  try {
    const video = await get('SELECT * FROM videos WHERE id = ?', [req.params.id]);
    if (!video.comments_enabled) return res.status(403).json({ error: 'Comments disabled' });
    const id = uuidv4();
    await run('INSERT INTO comments (id, user_id, video_id, content) VALUES (?, ?, ?, ?)', [
      id, req.user.id, req.params.id, req.body.content
    ]);
    res.json({ id, success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/videos/:id/comments', async (req, res) => {
  try {
    const comments = await all(`
      SELECT c.*, u.display_name as author_name, u.avatar_color as author_avatar,
        (SELECT COUNT(*) FROM replies WHERE comment_id = c.id) as reply_count
      FROM comments c
      JOIN users u ON c.user_id = u.id
      WHERE c.video_id = ?
      ORDER BY c.created_at DESC
    `, [req.params.id]);
    res.json(comments);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/comments/:id/replies', ensureAuth, async (req, res) => {
  try {
    const id = uuidv4();
    await run('INSERT INTO replies (id, user_id, comment_id, content) VALUES (?, ?, ?, ?)', [
      id, req.user.id, req.params.id, req.body.content
    ]);
    res.json({ id, success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/comments/:id/replies', async (req, res) => {
  try {
    const replies = await all(`
      SELECT r.*, u.display_name as author_name, u.avatar_color as author_avatar
      FROM replies r
      JOIN users u ON r.user_id = u.id
      WHERE r.comment_id = ?
      ORDER BY r.created_at ASC
    `, [req.params.id]);
    res.json(replies);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/videos/:id/toggle-comments', ensureAuth, async (req, res) => {
  try {
    const video = await get('SELECT * FROM videos WHERE id = ?', [req.params.id]);
    if (video.user_id !== req.user.id) return res.status(403).json({ error: 'Not authorized' });
    const newStatus = video.comments_enabled ? 0 : 1;
    await run('UPDATE videos SET comments_enabled = ? WHERE id = ?', [newStatus, req.params.id]);
    res.json({ commentsEnabled: !!newStatus });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/videos/user', ensureAuth, async (req, res) => {
  try {
    const videos = await all('SELECT * FROM videos WHERE user_id = ? ORDER BY created_at DESC', [req.user.id]);
    res.json(videos);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/video/:file', (req, res) => {
  const filePath = path.join(__dirname, 'public', 'uploads', req.params.file);
  if (!fs.existsSync(filePath)) return res.status(404).send('Video not found');
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const chunksize = (end - start) + 1;
    const file = fs.createReadStream(filePath, { start, end });
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': 'video/mp4'
    });
    file.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': 'video/mp4'
    });
    fs.createReadStream(filePath).pipe(res);
  }
});

initDb().then(() => {
  app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
}).catch(err => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});
