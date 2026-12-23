/* GameX Hub: shared by the home page and every game.
   Live presence (who is online, which game and room), friends playing with Join,
   invites, and room voice chat (WebRTC audio, signalled through Supabase).
   It does not change any game's own code. */
(function () {
  'use strict';
  var SUPA = { url: 'https://kzojsfcfxcoramooaqrp.supabase.co', key: 'sb_publishable_dJi129jroOXLguznI5WjBw_BocbmrqS' };
  var FILES = { ludo: 'ludo.html', carrom: 'carrom.html', 'tic-tac-toe': 'tic-tac-toe.html', 'drift-challenge': 'drift-challenge.html',
    'bike-racing': 'bike-racing.html', 'big-memory-match': 'big-memory-match.html', cricket: 'cricket.html', football: 'football.html' };
  var NAMES = { ludo: 'Ludo', carrom: 'Carrom', 'tic-tac-toe': 'Tic Tac Toe', 'drift-challenge': 'Drift Challenge',
    'bike-racing': 'Bike Racing', 'big-memory-match': 'Big Memory Match', cricket: 'Cricket', football: 'Football', home: 'Lobby' };
  var STUN = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];
  var GAME = (document.currentScript && document.currentScript.dataset.game) || 'home';
  var IS_HOME = GAME === 'home';

  var sb = null, live = null, me = null, room = null, lastPush = 0, connected = false, started = false;
  var friends = [], online = {}, voice = null, box = null, minimized = !IS_HOME;

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function session() { try { return JSON.parse(localStorage.getItem('gamex_session') || 'null'); } catch (e) { return null; } }
  function currentRoom() {
    var q = new URLSearchParams(location.search).get('room');
    if (q) return q.trim().toUpperCase();
    var el = document.getElementById('roomChipCode');
    if (el && el.textContent.trim() && el.offsetParent !== null) return el.textContent.trim().toUpperCase();
    return null;
  }
  function loadLib(cb) {
    if (window.supabase && window.supabase.createClient) return cb();
    var s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2'; s.onload = cb;
    document.head.appendChild(s);
  }
  function toast(msg, label, fn) {
    var t = document.createElement('div');
    t.style.cssText = 'position:fixed;left:14px;bottom:' + (IS_HOME ? '86' : '14') + 'px;z-index:100000;max-width:300px;padding:12px 14px;border-radius:14px;background:rgba(15,23,42,.95);color:#eef2ff;font:13px/1.4 system-ui,sans-serif;border:1px solid rgba(124,58,237,.5);box-shadow:0 12px 36px rgba(0,0,0,.45)';
    t.innerHTML = '<div>' + esc(msg) + '</div>' + (label ? '<button data-toast="1" style="margin-top:8px;border:0;border-radius:9px;padding:6px 12px;color:#fff;font-weight:600;background:linear-gradient(135deg,#7c3aed,#06b6d4);cursor:pointer">' + esc(label) + '</button>' : '');
    document.body.appendChild(t);
    if (label) { var b = t.querySelector('button'); if (b) b.onclick = function () { t.remove(); if (fn) fn(); }; }
    setTimeout(function () { t.remove(); }, label ? 15000 : 3000);
  }
  function openRoom(game, code) {
    if (!FILES[game] || !code) return;
    if (IS_HOME && typeof window.launchGame === 'function') return window.launchGame(game, code);
    location.href = FILES[game] + '?room=' + encodeURIComponent(code) + (me && me.guest ? '&guest=true' : '');
  }

  /* ---------- presence and invites ---------- */
  function pushPresence() {
    if (!live || !me || !connected) return;
    lastPush = Date.now();
    live.track({ name: me.name, avatar: me.avatar, game: GAME, room: room, ts: lastPush });
  }
  function startLive() {
    live = sb.channel('gamex-live', { config: { presence: { key: me.name }, broadcast: { self: false } } });
    live.on('presence', { event: 'sync' }, function () {
      var st = live.presenceState(); online = {};
      Object.keys(st).forEach(function (k) { if (st[k] && st[k][0]) online[k] = st[k][0]; });
      render();
    });
    live.on('broadcast', { event: 'invite' }, function (m) {
      var p = m.payload;
      if (!p || p.to !== me.name) return;
      toast(p.from + ' invited you to ' + (NAMES[p.game] || p.game) + ' · ' + p.room, 'Join', function () { openRoom(p.game, p.room); });
    });
    live.subscribe(function (status) { if (status === 'SUBSCRIBED') { connected = true; pushPresence(); render(); } });
  }
  function invite(name) {
    if (!live || !room) return;
    live.send({ type: 'broadcast', event: 'invite', payload: { to: name, from: me.name, game: GAME, room: room } });
    toast('Invite sent to ' + name + '.');
  }
  function loadFriends() {
    if (!sb || !me || me.guest) return render();
    sb.from('gamex_friendships').select('friend_username, friend_avatar').eq('owner_username', me.name).then(function (r) {
      if (!r.error && r.data) friends = r.data.map(function (x) { return { name: x.friend_username, avatar: x.friend_avatar }; });
      render();
    });
  }

  /* ---------- voice chat (one WebRTC mesh per room) ---------- */
  function sig(to, data) {
    if (voice && voice.ch) voice.ch.send({ type: 'broadcast', event: 'sig', payload: Object.assign({ to: to, from: me.name }, data) });
  }
  function dropPeer(name) {
    var p = voice && voice.peers[name]; if (!p) return;
    try { p.pc.close(); } catch (e) {}
    var a = document.getElementById('gxh-a-' + name); if (a) a.remove();
    delete voice.peers[name];
    render();
  }
  function makePeer(name, initiator) {
    var pc = new RTCPeerConnection({ iceServers: STUN });
    var peer = { pc: pc, pending: [] };
    voice.peers[name] = peer;
    voice.stream.getTracks().forEach(function (t) { pc.addTrack(t, voice.stream); });
    pc.onicecandidate = function (e) { if (e.candidate) sig(name, { candidate: e.candidate }); };
    pc.ontrack = function (e) {
      var a = document.getElementById('gxh-a-' + name);
      if (!a) { a = document.createElement('audio'); a.id = 'gxh-a-' + name; a.autoplay = true; document.body.appendChild(a); }
      a.srcObject = e.streams[0];
    };
    pc.onconnectionstatechange = function () { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') dropPeer(name); };
    if (initiator) {
      pc.createOffer().then(function (o) { return pc.setLocalDescription(o); })
        .then(function () { sig(name, { sdp: pc.localDescription }); }).catch(function () {});
    }
    return peer;
  }
  function flush(peer) { peer.pending.splice(0).forEach(function (c) { peer.pc.addIceCandidate(c).catch(function () {}); }); }
  async function onSignal(p) {
    if (!voice || !p || p.to !== me.name) return;
    try {
      var peer = voice.peers[p.from];
      if (p.sdp && p.sdp.type === 'offer') {
        if (peer) dropPeer(p.from);
        peer = makePeer(p.from, false);
        await peer.pc.setRemoteDescription(p.sdp); flush(peer);
        await peer.pc.setLocalDescription(await peer.pc.createAnswer());
        sig(p.from, { sdp: peer.pc.localDescription });
      } else if (p.sdp && p.sdp.type === 'answer' && peer) {
        await peer.pc.setRemoteDescription(p.sdp); flush(peer);
      } else if (p.candidate && peer) {
        if (peer.pc.remoteDescription) peer.pc.addIceCandidate(p.candidate).catch(function () {});
        else peer.pending.push(p.candidate);
      }
    } catch (e) { /* ignore a bad or late signal */ }
  }
  async function joinVoice() {
    if (!room || !sb) return toast('Open a game room first, then join voice.');
    if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) return toast('Voice chat needs a secure (https) connection.');
    var stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false }); }
    catch (e) { return toast('Microphone permission was blocked. Allow the microphone and try again.'); }
    var ch = sb.channel('gamex-voice:' + room, { config: { broadcast: { self: false }, presence: { key: me.name } } });
    voice = { room: room, ch: ch, stream: stream, peers: {}, members: [], muted: false };
    ch.on('broadcast', { event: 'sig' }, function (m) { onSignal(m.payload); });
    ch.on('presence', { event: 'sync' }, function () {
      var st = ch.presenceState();
      voice.members = Object.keys(st);
      voice.members.forEach(function (n) { if (n !== me.name && !voice.peers[n] && me.name < n) makePeer(n, true); });
      Object.keys(voice.peers).forEach(function (n) { if (voice.members.indexOf(n) < 0) dropPeer(n); });
      render();
    });
    ch.subscribe(function (s) { if (s === 'SUBSCRIBED') ch.track({ name: me.name }); });
    render();
  }
  function leaveVoice() {
    if (!voice) return;
    Object.keys(voice.peers).forEach(dropPeer);
    voice.stream.getTracks().forEach(function (t) { t.stop(); });
    try { sb.removeChannel(voice.ch); } catch (e) {}
    voice = null;
    render();
  }
  function toggleMute() {
    if (!voice) return;
    voice.muted = !voice.muted;
    voice.stream.getAudioTracks().forEach(function (t) { t.enabled = !voice.muted; });
    render();
  }

  /* ---------- panel ---------- */
  function build() {
    var st = document.createElement('style');
    st.textContent = '#gxh{position:fixed;right:14px;bottom:' + (IS_HOME ? '86px' : '14px') + ';z-index:99998;width:290px;max-height:70vh;overflow:auto;font:13px/1.35 system-ui,Segoe UI,Roboto,sans-serif;color:#eef2ff;background:rgba(15,23,42,.94);border:1px solid rgba(124,58,237,.45);border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.45)}' +
      '#gxh .gxh-head{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;cursor:pointer;font-weight:700}' +
      '#gxh .gxh-body{padding:0 12px 12px}#gxh .gxh-sec{margin-top:8px;font-size:11px;text-transform:uppercase;letter-spacing:.8px;color:#a5b4fc}' +
      '#gxh .gxh-row{display:flex;align-items:center;gap:8px;padding:7px 0;border-top:1px solid rgba(148,163,184,.15)}' +
      '#gxh img{width:28px;height:28px;border-radius:8px;background:#1e293b}#gxh .gxh-name{flex:1;min-width:0}' +
      '#gxh .gxh-sub{font-size:11px;color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
      '#gxh .gxh-dot{width:8px;height:8px;border-radius:50%;display:inline-block;margin-right:6px}' +
      '#gxh button{border:0;border-radius:9px;padding:6px 10px;font-size:12px;font-weight:600;color:#fff;cursor:pointer;background:linear-gradient(135deg,#7c3aed,#06b6d4)}' +
      '#gxh button.alt{background:rgba(148,163,184,.25)}';
    document.head.appendChild(st);
    box = document.createElement('div');
    box.id = 'gxh';
    box.onclick = onClick;
    document.body.appendChild(box);
  }
  function onClick(e) {
    if (e.target && e.target.closest && e.target.closest('#gxhHead')) { minimized = !minimized; return render(); }
    var t = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
    if (!t) return;
    var act = t.getAttribute('data-act'), v = t.getAttribute('data-v') || '';
    if (act === 'join') { var parts = v.split('|'); openRoom(parts[0], parts[1]); }
    else if (act === 'invite') invite(v);
    else if (act === 'voice-join') joinVoice();
    else if (act === 'mute') toggleMute();
    else if (act === 'voice-leave') leaveVoice();
  }
  function render() {
    if (!box || !me) return;
    var count = Object.keys(online).length;
    var head = '<div id="gxhHead" class="gxh-head"><span><span class="gxh-dot" style="background:' + (connected ? '#22c55e' : '#94a3b8') + '"></span>GameX Party</span><span class="gxh-sub">' + count + ' online ' + (minimized ? '▲' : '▼') + '</span></div>';
    if (minimized) { box.innerHTML = head; return; }

    var h = head + '<div class="gxh-body"><div class="gxh-sec">' + (room ? 'Room ' + esc(room) + ' · ' + esc(NAMES[GAME] || GAME) : 'Not in a room') + '</div>';
    if (me.guest) h += '<div class="gxh-sub">Sign in to add friends and see who is playing.</div>';
    else if (!friends.length) h += '<div class="gxh-sub">No friends yet. Add them on the Friends page.</div>';
    (me.guest ? [] : friends).forEach(function (f) {
      var p = online[f.name], sub = 'Offline', btn = '';
      if (p) {
        if (p.room && p.room === room) sub = 'In your room';
        else if (p.room) {
          sub = (NAMES[p.game] || p.game) + ' · ' + p.room;
          if (FILES[p.game]) btn = '<button data-act="join" data-v="' + esc(p.game) + '|' + esc(p.room) + '">Join</button>';
        } else {
          sub = 'Online · ' + (NAMES[p.game] || 'Lobby');
          if (room) btn = '<button class="alt" data-act="invite" data-v="' + esc(f.name) + '">Invite</button>';
        }
      }
      h += '<div class="gxh-row"><img src="' + esc(f.avatar || (p && p.avatar) || '') + '" alt="">' +
        '<div class="gxh-name"><div>' + esc(f.name) + '</div><div class="gxh-sub">' + esc(sub) + '</div></div>' + btn + '</div>';
    });

    h += '<div class="gxh-sec">Voice chat</div>';
    if (!room) h += '<div class="gxh-sub">Voice opens inside a game room. Friends in the same room can talk.</div>';
    else if (!voice || voice.room !== room) h += '<button data-act="voice-join">Join voice</button>';
    else h += '<div class="gxh-sub">In voice: ' + esc(voice.members.join(', ')) + '</div>' +
      '<div style="margin-top:6px;display:flex;gap:6px"><button class="alt" data-act="mute">' + (voice.muted ? 'Unmute' : 'Mute') + '</button>' +
      '<button class="alt" data-act="voice-leave">Leave voice</button></div>';
    box.innerHTML = h + '</div>';
  }
  function tick() {
    var r = currentRoom();
    if (r !== room) {
      room = r;
      if (voice && voice.room !== room) leaveVoice();
      pushPresence();
    } else if (Date.now() - lastPush > 15000) pushPresence();
    render();
  }

  /* ---------- start (waits for sign-in, so the panel also appears after signing in on the home page) ---------- */
  function tryStart() {
    if (started) return true;
    var s = session();
    if (!s || !s.username) return false;
    me = { name: s.username, avatar: s.avatar, guest: !!s.isGuest };
    started = true;
    loadLib(function () {
      try {
        sb = window.supabase.createClient(SUPA.url, SUPA.key);
        build();
        room = currentRoom();
        startLive();
        loadFriends();
        setInterval(loadFriends, 30000);
        setInterval(tick, 2000);
        tick();
      } catch (e) { console.warn('GameX Hub could not start:', e); }
    });
    return true;
  }
  if (!tryStart()) {
    var wait = setInterval(function () { if (tryStart()) clearInterval(wait); }, 1000);
  }
})();
