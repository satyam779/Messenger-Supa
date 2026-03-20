const statusEl = document.getElementById("status");
const authSection = document.getElementById("auth-section");
const chatSection = document.getElementById("chat-section");
const registerForm = document.getElementById("register-form");
const loginForm = document.getElementById("login-form");
const showRegisterBtn = document.getElementById("show-register-btn");
const showLoginBtn = document.getElementById("show-login-btn");
const logoutBtn = document.getElementById("logout-btn");
const meUsernameEl = document.getElementById("me-username");
const meAvatarEl = document.getElementById("me-avatar");
const usersListEl = document.getElementById("users-list");
const activeChatTitleEl = document.getElementById("active-chat-title");
const messagesListEl = document.getElementById("messages-list");
const messageForm = document.getElementById("message-form");
const messageInput = document.getElementById("message-input");

const SUPABASE_CONFIG_ENDPOINT = "/api/env";
const ONLINE_WINDOW_MS = 45_000;
const PRESENCE_HEARTBEAT_MS = 20_000;

let supabaseClient = null;
let me = null;
let users = [];
let selectedUser = null;
let presenceInterval = null;
let realtimeChannel = null;
let authSubscription = null;
const unreadByUserId = new Map();

function setStatus(text, isError = false) {
  statusEl.textContent = text || "";
  statusEl.classList.toggle("error", isError);
}

function sanitizeUsername(rawUsername) {
  if (typeof rawUsername !== "string") {
    return "";
  }

  const username = rawUsername.trim().toLowerCase();
  const usernameRegex = /^[a-z0-9_]{3,20}$/;
  return usernameRegex.test(username) ? username : "";
}

function deriveUsernameFromEmail(email) {
  if (typeof email !== "string") {
    return "";
  }

  const localPart = email.trim().toLowerCase().split("@")[0] || "";
  const normalized = localPart.replace(/[^a-z0-9_]/g, "").slice(0, 20);
  return sanitizeUsername(normalized);
}

function showRegisterForm() {
  loginForm.classList.add("hidden");
  registerForm.classList.remove("hidden");
  setStatus("");
}

function showLoginForm() {
  registerForm.classList.add("hidden");
  loginForm.classList.remove("hidden");
  setStatus("");
}

function showChatUI() {
  authSection.classList.add("hidden");
  chatSection.classList.remove("hidden");
  const myName = getDisplayUsername(me);
  meUsernameEl.textContent = myName;
  meAvatarEl.textContent = getInitials(myName);
  updateComposerState();
}

function showAuthUI() {
  chatSection.classList.add("hidden");
  authSection.classList.remove("hidden");
  showLoginForm();
  usersListEl.innerHTML = "";
  messagesListEl.innerHTML = "";
  activeChatTitleEl.textContent = "Select a user to start chatting";
  selectedUser = null;
  updateComposerState();
}

function updateComposerState() {
  const sendButton = messageForm.querySelector("button");
  const isEnabled = Boolean(selectedUser && me);

  messageInput.disabled = !isEnabled;
  sendButton.disabled = !isEnabled;

  if (!isEnabled) {
    messageInput.value = "";
    messageInput.placeholder = "Select a user to start chatting";
    return;
  }

  messageInput.placeholder = `Message ${getDisplayUsername(selectedUser)}`;
}

function getInitials(username) {
  const clean = (username || "").trim();
  if (!clean) {
    return "?";
  }

  const parts = clean.split("_").filter(Boolean);
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

function getDisplayUsername(user) {
  const raw = user && typeof user.username === "string" ? user.username : "";
  const clean = raw.trim();
  if (clean) {
    return clean;
  }

  if (user && user.id) {
    return `user_${String(user.id).slice(0, 8)}`;
  }

  return "unknown_user";
}

function formatTime(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function isOnline(user) {
  if (!user || !user.last_seen_at) {
    return false;
  }

  const lastSeen = new Date(user.last_seen_at).getTime();
  if (Number.isNaN(lastSeen)) {
    return false;
  }
  return Date.now() - lastSeen < ONLINE_WINDOW_MS;
}

function resetLocalState() {
  me = null;
  users = [];
  selectedUser = null;
  unreadByUserId.clear();
  stopPresenceHeartbeat();
  cleanupRealtime();
}

async function loadSupabaseConfig() {
  const response = await fetch(SUPABASE_CONFIG_ENDPOINT, { method: "GET" });
  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(body.error || "Unable to load Supabase configuration");
  }

  const supabaseUrl = body.supabaseUrl || "";
  const supabaseAnonKey = body.supabaseAnonKey || "";

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("Supabase environment variables are missing on Vercel");
  }

  return { supabaseUrl, supabaseAnonKey };
}

function initSupabaseClient(config) {
  if (!window.supabase || typeof window.supabase.createClient !== "function") {
    throw new Error("Supabase client SDK failed to load");
  }

  const { createClient } = window.supabase;
  supabaseClient = createClient(config.supabaseUrl, config.supabaseAnonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      storage: window.sessionStorage,
      storageKey: "messenger-auth"
    }
  });
}

async function ensureProfile(user, preferredUsername = "") {
  const fallbackUsername =
    sanitizeUsername(preferredUsername) ||
    sanitizeUsername(user?.user_metadata?.username || "") ||
    deriveUsernameFromEmail(user?.email || "");

  if (!fallbackUsername) {
    throw new Error("A valid username is required (3-20 chars: a-z, 0-9, _)");
  }

  const { data: existingProfile, error: existingError } = await supabaseClient
    .from("profiles")
    .select("id, username, last_seen_at")
    .eq("id", user.id)
    .maybeSingle();

  if (existingError) {
    throw existingError;
  }

  if (existingProfile) {
    return existingProfile;
  }

  const { data: insertedProfile, error: insertError } = await supabaseClient
    .from("profiles")
    .insert({
      id: user.id,
      username: fallbackUsername,
      last_seen_at: new Date().toISOString()
    })
    .select("id, username, last_seen_at")
    .single();

  if (!insertError) {
    return insertedProfile;
  }

  if (insertError.code === "23505") {
    const uniqueUsername = `${fallbackUsername.slice(0, 15)}_${user.id.slice(0, 4)}`;
    const { data: retryProfile, error: retryError } = await supabaseClient
      .from("profiles")
      .insert({
        id: user.id,
        username: uniqueUsername,
        last_seen_at: new Date().toISOString()
      })
      .select("id, username, last_seen_at")
      .single();

    if (retryError) {
      throw retryError;
    }

    return retryProfile;
  }

  throw insertError;
}

async function loadMeProfile(userId) {
  const { data, error } = await supabaseClient
    .from("profiles")
    .select("id, username, last_seen_at")
    .eq("id", userId)
    .single();

  if (error) {
    throw error;
  }

  me = data;
  return data;
}

async function loadUsers() {
  const { data, error } = await supabaseClient
    .from("profiles")
    .select("id, username, last_seen_at")
    .order("username", { ascending: true });

  if (error) {
    throw error;
  }

  users = data || [];
  renderUsers();
}

function renderUsers() {
  const chatUsers = users.filter((user) => user.id !== me.id);
  if (selectedUser) {
    selectedUser = chatUsers.find((user) => user.id === selectedUser.id) || null;
  }

  usersListEl.innerHTML = "";

  if (chatUsers.length === 0) {
    usersListEl.innerHTML = "<li>No users yet</li>";
    selectedUser = null;
    messagesListEl.innerHTML = "";
    activeChatTitleEl.textContent = "Select a user to start chatting";
    updateComposerState();
    return;
  }

  chatUsers.forEach((user) => {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    const avatar = document.createElement("span");
    const userMeta = document.createElement("span");
    const userNameRow = document.createElement("span");
    const userName = document.createElement("span");
    const unreadDot = document.createElement("span");
    const userPresence = document.createElement("span");
    const onlineDot = document.createElement("span");

    const displayUsername = getDisplayUsername(user);
    const selected = selectedUser && selectedUser.id === user.id;
    const online = isOnline(user);
    const unreadCount = unreadByUserId.get(user.id) || 0;

    btn.className = `user-btn ${selected ? "active" : ""}`;
    btn.type = "button";

    avatar.className = "avatar";
    avatar.textContent = getInitials(displayUsername);

    userMeta.className = "user-meta";
    userNameRow.className = "user-name-row";
    userName.className = "user-name";
    userName.textContent = displayUsername;
    unreadDot.className = `unread-dot ${unreadCount > 0 ? "visible" : ""}`;
    unreadDot.title = unreadCount > 0 ? "Unread messages" : "";
    userNameRow.appendChild(userName);
    userNameRow.appendChild(unreadDot);

    userPresence.className = "user-presence";
    onlineDot.className = `online-dot ${online ? "online" : ""}`;
    userPresence.appendChild(onlineDot);
    userPresence.appendChild(document.createTextNode(online ? "Online" : "Offline"));

    userMeta.appendChild(userNameRow);
    userMeta.appendChild(userPresence);
    btn.appendChild(avatar);
    btn.appendChild(userMeta);

    btn.addEventListener("click", async () => {
      unreadByUserId.delete(user.id);
      selectedUser = user;
      activeChatTitleEl.textContent = `Chat with ${displayUsername}`;
      renderUsers();
      updateComposerState();
      try {
        await loadConversation();
      } catch (error) {
        setStatus(error.message || "Unable to load conversation", true);
      }
    });

    li.appendChild(btn);
    usersListEl.appendChild(li);
  });

  if (!selectedUser) {
    activeChatTitleEl.textContent = "Select a user to start chatting";
    messagesListEl.innerHTML = "";
  }

  updateComposerState();
}

function renderMessages(messages) {
  messagesListEl.innerHTML = "";
  const activeUserName = getDisplayUsername(selectedUser);
  messages.forEach((message) => {
    const wrapper = document.createElement("div");
    const body = document.createElement("div");
    const meta = document.createElement("div");
    const mine = message.sender_id === me.id;

    wrapper.className = `msg ${mine ? "mine" : "theirs"}`;
    body.textContent = message.text;
    meta.className = "msg-meta";
    meta.textContent = `${mine ? "You" : activeUserName} - ${formatTime(message.created_at)}`;

    wrapper.appendChild(body);
    wrapper.appendChild(meta);
    messagesListEl.appendChild(wrapper);
  });

  messagesListEl.scrollTop = messagesListEl.scrollHeight;
}

async function loadConversation() {
  if (!selectedUser || !me) {
    return;
  }

  const conversationFilter = `and(sender_id.eq.${me.id},recipient_id.eq.${selectedUser.id}),and(sender_id.eq.${selectedUser.id},recipient_id.eq.${me.id})`;
  const { data, error } = await supabaseClient
    .from("messages")
    .select("id, sender_id, recipient_id, text, created_at")
    .or(conversationFilter)
    .order("created_at", { ascending: true })
    .limit(200);

  if (error) {
    throw error;
  }

  renderMessages(data || []);
}

async function updateMyPresence() {
  if (!me) {
    return;
  }

  const { error } = await supabaseClient
    .from("profiles")
    .update({ last_seen_at: new Date().toISOString() })
    .eq("id", me.id);

  if (error) {
    throw error;
  }
}

function stopPresenceHeartbeat() {
  if (!presenceInterval) {
    return;
  }

  clearInterval(presenceInterval);
  presenceInterval = null;
}

function startPresenceHeartbeat() {
  stopPresenceHeartbeat();

  const tick = async () => {
    try {
      await updateMyPresence();
    } catch {
      // Ignore transient connection errors. UI will recover on next successful tick.
    }
  };

  tick();
  presenceInterval = setInterval(tick, PRESENCE_HEARTBEAT_MS);
}

function cleanupRealtime() {
  if (!supabaseClient || !realtimeChannel) {
    return;
  }

  supabaseClient.removeChannel(realtimeChannel);
  realtimeChannel = null;
}

function subscribeRealtime() {
  cleanupRealtime();

  realtimeChannel = supabaseClient
    .channel(`messenger-${me.id}`)
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "messages" },
      async (payload) => {
        const message = payload.new;
        if (!message || !me) {
          return;
        }

        const isRelevantMessage = message.sender_id === me.id || message.recipient_id === me.id;
        if (!isRelevantMessage) {
          return;
        }

        const peerUserId = message.sender_id === me.id ? message.recipient_id : message.sender_id;
        const isCurrentConversation = Boolean(selectedUser && selectedUser.id === peerUserId);

        if (isCurrentConversation) {
          try {
            await loadConversation();
          } catch {
            // Ignore transient errors; next update will refresh conversation.
          }
          return;
        }

        if (message.sender_id !== me.id) {
          unreadByUserId.set(peerUserId, (unreadByUserId.get(peerUserId) || 0) + 1);
          renderUsers();
        }
      }
    )
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "profiles" },
      async () => {
        try {
          await loadUsers();
        } catch {
          // Ignore transient errors to avoid interrupting active chat.
        }
      }
    )
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "profiles" },
      async () => {
        try {
          await loadUsers();
        } catch {
          // Ignore transient errors to avoid interrupting active chat.
        }
      }
    )
    .subscribe((status) => {
      if (status === "CHANNEL_ERROR") {
        setStatus("Realtime channel error. Refresh if updates stop.", true);
      }
    });
}

async function hydrateChatSession(user) {
  await ensureProfile(user);
  await loadMeProfile(user.id);
  showChatUI();
  await loadUsers();
  subscribeRealtime();
  startPresenceHeartbeat();
}

showRegisterBtn.addEventListener("click", () => {
  showRegisterForm();
});

showLoginBtn.addEventListener("click", () => {
  showLoginForm();
});

registerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(registerForm);
  const email = String(form.get("email") || "").trim().toLowerCase();
  const username = sanitizeUsername(String(form.get("username") || ""));
  const password = String(form.get("password") || "");

  if (!username) {
    setStatus("Username must be 3-20 chars: a-z, 0-9, _", true);
    return;
  }

  try {
    const { data, error } = await supabaseClient.auth.signUp({
      email,
      password,
      options: {
        data: { username }
      }
    });

    if (error) {
      throw error;
    }

    registerForm.reset();

    if (!data.session || !data.user) {
      showLoginForm();
      setStatus("Account created. Confirm your email, then login.");
      return;
    }

    await hydrateChatSession(data.user);
    setStatus("Account created and logged in.");
  } catch (error) {
    setStatus(error.message || "Signup failed", true);
  }
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(loginForm);
  const email = String(form.get("email") || "").trim().toLowerCase();
  const password = String(form.get("password") || "");

  try {
    const { data, error } = await supabaseClient.auth.signInWithPassword({
      email,
      password
    });

    if (error) {
      throw error;
    }

    if (!data.user) {
      throw new Error("Login failed");
    }

    await hydrateChatSession(data.user);
    loginForm.reset();
    setStatus("Logged in.");
  } catch (error) {
    setStatus(error.message || "Login failed", true);
  }
});

logoutBtn.addEventListener("click", async () => {
  try {
    const { error } = await supabaseClient.auth.signOut();
    if (error) {
      throw error;
    }

    resetLocalState();
    showAuthUI();
    setStatus("Logged out.");
  } catch (error) {
    setStatus(error.message || "Logout failed", true);
  }
});

messageForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  if (!selectedUser || !me) {
    setStatus("Select a user first.", true);
    return;
  }

  const text = messageInput.value.trim();
  if (!text) {
    return;
  }

  try {
    const { error } = await supabaseClient.from("messages").insert({
      sender_id: me.id,
      recipient_id: selectedUser.id,
      text
    });

    if (error) {
      throw error;
    }

    messageInput.value = "";
    await loadConversation();
  } catch (error) {
    setStatus(error.message || "Message send failed", true);
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && me) {
    updateMyPresence().catch(() => {});
  }
});

async function bootstrap() {
  try {
    const config = await loadSupabaseConfig();
    initSupabaseClient(config);

    if (!authSubscription) {
      const { data } = supabaseClient.auth.onAuthStateChange((event, session) => {
        if (event === "SIGNED_OUT" || !session) {
          resetLocalState();
          showAuthUI();
        }
      });
      authSubscription = data.subscription;
    }

    const { data, error } = await supabaseClient.auth.getSession();
    if (error) {
      throw error;
    }

    if (data?.session?.user) {
      await hydrateChatSession(data.session.user);
      return;
    }

    showAuthUI();
  } catch (error) {
    showAuthUI();
    setStatus(error.message || "App failed to initialize", true);
  }
}

bootstrap();
