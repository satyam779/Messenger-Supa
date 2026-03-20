const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs/promises");
const crypto = require("crypto");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "replace-this-secret-in-production";
const DATA_DIR = process.env.DATA_DIR || "/tmp/data";
const USERS_FILE = path.join(DATA_DIR, "users.json");
const MESSAGES_FILE = path.join(DATA_DIR, "messages.json");

const onlineUsers = new Map();
const socketToUser = new Map();

async function ensureDataFiles() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await ensureFile(USERS_FILE, []);
  await ensureFile(MESSAGES_FILE, []);
}

async function ensureFile(filePath, defaultValue) {
  try {
    await fs.access(filePath);
  } catch {
    await fs.writeFile(filePath, JSON.stringify(defaultValue, null, 2), "utf8");
  }
}

async function readJson(filePath) {
  const content = await fs.readFile(filePath, "utf8");
  return JSON.parse(content || "[]");
}

async function writeJson(filePath, value) {
  await fs.writeFile(filePath, JSON.stringify(value, null, 2), "utf8");
}

function sanitizeUsername(rawUsername) {
  if (typeof rawUsername !== "string") {
    return "";
  }

  const username = rawUsername.trim().toLowerCase();
  const usernameRegex = /^[a-z0-9_]{3,20}$/;
  return usernameRegex.test(username) ? username : "";
}

function sanitizePassword(rawPassword) {
  if (typeof rawPassword !== "string") {
    return "";
  }
  const password = rawPassword.trim();
  return password.length >= 6 ? password : "";
}

function sanitizeMessage(rawText) {
  if (typeof rawText !== "string") {
    return "";
  }
  const text = rawText.trim();
  if (!text || text.length > 1000) {
    return "";
  }
  return text;
}

function createToken(user) {
  return jwt.sign(
    {
      userId: user.id,
      username: user.username
    },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
}

async function getUsers() {
  return readJson(USERS_FILE);
}

async function getMessages() {
  return readJson(MESSAGES_FILE);
}

async function getUserListWithPresence() {
  const users = await getUsers();
  return users.map((user) => ({
    id: user.id,
    username: user.username,
    online: onlineUsers.has(user.id)
  }));
}

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || "";
  const [, token] = authHeader.split(" ");

  if (!token) {
    return res.status(401).json({ error: "Missing token" });
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.authUser = payload;
    return next();
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }
}

async function broadcastPresence() {
  const users = await getUserListWithPresence();
  io.emit("presence", users);
}

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.post("/api/register", async (req, res) => {
  const username = sanitizeUsername(req.body.username);
  const password = sanitizePassword(req.body.password);

  if (!username || !password) {
    return res.status(400).json({
      error: "Username must be 3-20 chars [a-z0-9_] and password must be at least 6 chars."
    });
  }

  const users = await getUsers();
  const existing = users.find((user) => user.username === username);
  if (existing) {
    return res.status(409).json({ error: "Username already exists" });
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const newUser = {
    id: crypto.randomUUID(),
    username,
    passwordHash,
    createdAt: new Date().toISOString()
  };

  users.push(newUser);
  await writeJson(USERS_FILE, users);

  const token = createToken(newUser);
  return res.status(201).json({
    token,
    user: {
      id: newUser.id,
      username: newUser.username
    }
  });
});

app.post("/api/login", async (req, res) => {
  const username = sanitizeUsername(req.body.username);
  const password = typeof req.body.password === "string" ? req.body.password : "";

  if (!username || !password) {
    return res.status(400).json({ error: "Username and password are required" });
  }

  const users = await getUsers();
  const user = users.find((item) => item.username === username);
  if (!user) {
    return res.status(401).json({ error: "Invalid username or password" });
  }

  const isMatch = await bcrypt.compare(password, user.passwordHash);
  if (!isMatch) {
    return res.status(401).json({ error: "Invalid username or password" });
  }

  const token = createToken(user);
  return res.json({
    token,
    user: {
      id: user.id,
      username: user.username
    }
  });
});

app.get("/api/me", authMiddleware, async (req, res) => {
  const users = await getUsers();
  const user = users.find((item) => item.id === req.authUser.userId);

  if (!user) {
    return res.status(404).json({ error: "User not found" });
  }

  return res.json({
    id: user.id,
    username: user.username
  });
});

app.get("/api/users", authMiddleware, async (req, res) => {
  const users = await getUserListWithPresence();
  return res.json(users);
});

app.get("/api/messages/:username", authMiddleware, async (req, res) => {
  const targetUsername = sanitizeUsername(req.params.username);
  if (!targetUsername) {
    return res.status(400).json({ error: "Invalid username" });
  }

  const users = await getUsers();
  const me = users.find((item) => item.id === req.authUser.userId);
  const targetUser = users.find((item) => item.username === targetUsername);

  if (!me || !targetUser) {
    return res.status(404).json({ error: "User not found" });
  }

  const messages = await getMessages();
  const conversation = messages
    .filter(
      (message) =>
        (message.fromUserId === me.id && message.toUserId === targetUser.id) ||
        (message.fromUserId === targetUser.id && message.toUserId === me.id)
    )
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
    .slice(-200);

  return res.json(conversation);
});

io.use((socket, next) => {
  const token = socket.handshake.auth && socket.handshake.auth.token;
  if (!token) {
    return next(new Error("Missing token"));
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    socket.user = payload;
    return next();
  } catch {
    return next(new Error("Invalid token"));
  }
});

io.on("connection", async (socket) => {
  const { userId } = socket.user;

  socketToUser.set(socket.id, userId);
  if (!onlineUsers.has(userId)) {
    onlineUsers.set(userId, new Set());
  }
  onlineUsers.get(userId).add(socket.id);
  socket.join(`user:${userId}`);

  await broadcastPresence();

  socket.on("private_message", async (payload) => {
    const toUsername = sanitizeUsername(payload && payload.toUsername);
    const text = sanitizeMessage(payload && payload.text);

    if (!toUsername || !text) {
      socket.emit("message_error", { error: "Invalid message" });
      return;
    }

    const users = await getUsers();
    const sender = users.find((user) => user.id === socket.user.userId);
    const recipient = users.find((user) => user.username === toUsername);

    if (!sender || !recipient) {
      socket.emit("message_error", { error: "User not found" });
      return;
    }

    const messages = await getMessages();
    const message = {
      id: crypto.randomUUID(),
      fromUserId: sender.id,
      fromUsername: sender.username,
      toUserId: recipient.id,
      toUsername: recipient.username,
      text,
      createdAt: new Date().toISOString()
    };

    messages.push(message);
    await writeJson(MESSAGES_FILE, messages);

    io.to(`user:${sender.id}`).emit("private_message", message);
    io.to(`user:${recipient.id}`).emit("private_message", message);
  });

  socket.on("disconnect", async () => {
    const disconnectUserId = socketToUser.get(socket.id);
    socketToUser.delete(socket.id);

    if (!disconnectUserId || !onlineUsers.has(disconnectUserId)) {
      return;
    }

    const sockets = onlineUsers.get(disconnectUserId);
    sockets.delete(socket.id);
    if (sockets.size === 0) {
      onlineUsers.delete(disconnectUserId);
    }

    await broadcastPresence();
  });
});

async function start() {
  await ensureDataFiles();
  server.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

start();
