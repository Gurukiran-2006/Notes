const {WebSocketServer,WebSocket}=require("ws");
const Y=require("yjs");
const syncProtocol=require("y-protocols/sync");
const awarenessProtocol=require("y-protocols/awareness");
const encoding=require("lib0/encoding");
const decoding=require("lib0/decoding");
const {isOriginAllowed,getUserFromRequest,getRoleForNote,getProfile}=require("./auth");
const {getRole}=require("../utils/access");
const {sanitizeAwareness,colorFor}=require("./presence");
const authProtocol=require("y-protocols/auth");
const {loadInto,saveDoc,MAX_DOC_BYTES}=require("./persistence");
const Note=require("../models/notes");
const bus=require("./redisBus");
const {monitorEventLoopDelay}=require("perf_hooks");
const {hit,clientIpOf}=require("../utils/rateLimit");

const WS_IP_PER_MIN = Number(process.env.WS_HANDSHAKES_PER_MIN_IP || 300);
const WS_USER_PER_MIN = Number(process.env.WS_HANDSHAKES_PER_MIN_USER || 120);
const MSG_BURST = Number(process.env.WS_MSG_BURST || 300);
const MSG_PER_SEC = Number(process.env.WS_MSG_PER_SEC || 100);

const LOOP_RESOLUTION_MS = 10;
const loopDelay = monitorEventLoopDelay({resolution:LOOP_RESOLUTION_MS});
loopDelay.enable();


const MSG_SYNC=0;
const MSG_AWARENESS=1;

const MSG_AUTH = 2; // the standard Yjs message type for "permission denied"

// Message types sent between servers through Redis
const T_UPDATE = 0;    // a document update
const T_SYNC = 1;      // "here's what I have, send me what I'm missing"
const T_AWARENESS = 2; // presence changes
const T_ACCESS = 3;    // sharing changed
const T_CLOSED = 4;    // the note was deleted

// Where a document change came from, so a server never re-publishes or re-saves it
const REDIS_ORIGIN = Symbol("redis");
const DB_ORIGIN = Symbol("db");
const EMPTY = new Uint8Array(0);
const RESYNC_MS = Number(process.env.RESYNC_MS || 30000);

const ROSTER_TTL_SEC=120;      
const ROSTER_STALE_MS=45000;  
const ROSTER_REFRESH_MS=15000;

bus.init();

const HEARTBEAT_MS = Number(process.env.WS_HEARTBEAT_MS || 15000);

// A message never needs to be bigger than a whole document, and a document is capped at MAX_DOC_BYTES
const MAX_MESSAGE_BYTES = MAX_DOC_BYTES + 64 * 1024;

const SAVE_DEBOUNCE_MS=2000;
const SAVE_MAX_WAIT_MS=10000;
const OBJECT_ID=/^[0-9a-f]{24}$/i;
const MAX_CONNS_PER_USER_PER_ROOM = 5; // browser tabs per user per note

const rooms=new Map();
const loading=new Map();
let lastPresenceWarn=0;

const send=(ws,message)=>{
    if(ws.readyState!==WebSocket.OPEN) return;

    ws.send(message,(err)=>{
        if(err) ws.close();
    });
};

const reject = (socket, code, text, retryAfter) => {
  const extra = retryAfter ? `Retry-After: ${retryAfter}\r\n` : "";
  socket.write(`HTTP/1.1 ${code} ${text}\r\n${extra}Connection: close\r\n\r\n`);
  socket.destroy();
};

// Saves shortly after the last change, but never waits longer than SAVE_MAX_WAIT_MS while people keep typing
const scheduleSave=(room,delay=SAVE_DEBOUNCE_MS)=>{
    if(room.destroyed) return;
    room.dirty=true;

    const now=Date.now();
    if(!room.firstDirtyAt){
        room.firstDirtyAt=now;
    }

    const wait=Math.max(0,Math.min(delay,room.firstDirtyAt+SAVE_MAX_WAIT_MS-now));
    clearTimeout(room.timer);
    room.timer=setTimeout(()=>saveNow(room),wait);
};

// Writes the room to MongoDB. Saves are chained so two never overlap
const saveNow=(room)=>{
    clearTimeout(room.timer);
    room.timer=null;
    room.firstDirtyAt=0;
    room.dirty=false;

    room.saving=room.saving.then(async ()=>{
        try{
           await saveDoc(room.id,room.doc,bus.enabled ? {mergeOrigin:DB_ORIGIN}:{});
        }
        catch(err){
            if(err.code==="DOC_TOO_LARGE"){
                room.locked=true;   
                console.error(`[ws] ${room.id}: ${err.message}. The room is now read-only`);
                return;
            }
            console.error(`[ws] save failed : ${room.id}:`,err.message);
            scheduleSave(room,5000);
        }
    });

    return room.saving;
};

// Saves anything unsaved and waits for saves in progress to finish
const flush=async(room)=>{
    if(room.dirty) saveNow(room);
    await room.saving;
};

// Loads a note into a live room and joins its Redis channel. Returns null if the note doesn't exist
const createRoom=async(id)=>{
    const doc=new Y.Doc();
    const {found,seeded}=await loadInto(id,doc);
  
    if(!found){
        doc.destroy();
        return null;
    }

    const room={
        id,
        doc,
        conns:new Map(),
        destroyed:false,
        dirty:false,
        timer:null,
        rosterTimer:null,
        locked: false,   
        firstDirtyAt:0,
        saving:Promise.resolve(),
    };
    
    //awareness tells us who's online ,their cursor movement
    room.awareness=new awarenessProtocol.Awareness(doc);
    room.awareness.setLocalState(null);

    room.doc.on("update",(update,origin)=>{
        if(origin!==DB_ORIGIN) scheduleSave(room);

        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeUpdate(enc, update);
        const msg = encoding.toUint8Array(enc);
        room.conns.forEach((_,ws)=> {if(ws!==origin) send(ws,msg)
    });

        if (origin!==REDIS_ORIGIN && origin!==DB_ORIGIN) bus.publish(room.id,T_UPDATE,update);
    });

  //presence changes:who is online who is using the cursor updates are provided here
    room.awareness.on("update",({added,updated,removed},origin)=>{
    if(origin && room.conns.has(origin)){
    const ids=room.conns.get(origin);
    added.forEach((cid)=> ids.add(cid));
    removed.forEach((cid)=>ids.delete(cid));
    }

    const changed=added.concat(updated,removed);
    const enc=encoding.createEncoder();
    encoding.writeVarUint(enc,MSG_AWARENESS);
    encoding.writeVarUint8Array(
        enc,
        awarenessProtocol.encodeAwarenessUpdate(room.awareness,changed)
    );
   
    const msg=encoding.toUint8Array(enc);
    room.conns.forEach((_,ws)=>send(ws,msg));

     if(origin!==REDIS_ORIGIN && origin!=="timeout") publishAwareness(room,changed);
  });

  rooms.set(id,room);
  if(bus.enabled){
  bus
    .subscribe(id,(type,payload)=>handleBusMessage(room,type,payload))
    .then(()=>publishSync(room,1))
    .catch((e)=>console.error("[ws] redis subscribe failed:",e.message));
}
  if(seeded) await saveNow(room);   
  return room;
};

// Returns the live room for a note. Simultaneous callers share one load
const getRoom=(id)=>{
    let ready=rooms.get(id);
    if(ready) return Promise.resolve(ready);
    
    //check whether the room creation is already pending or not 
    let pending=loading.get(id);
    if(!pending){
        pending=createRoom(id).finally(()=>loading.delete(id));
        loading.set(id,pending);
    }
    return pending;
};

// Who is connected to THIS server for a note (one entry per user)
const localRoster=(room)=>{
  const byUser=new Map();
  room.conns.forEach((_,ws)=>{
    const entry=byUser.get(ws.userId) || {id:ws.userId,name:ws.userName,color:ws.color,role:ws.role,connections:0};
    entry.connections+=1;
    byUser.set(ws.userId,entry);
  });
  return [...byUser.values()];
};

// Writes this server's list to Redis so any server can answer /presence
const publishRoster=(room)=>{
  const redis=bus.client();
  if(!redis) return;
  const key=`presence:${room.id}`;
  const roster=localRoster(room);
  const pending=roster.length
    ? redis.multi().hset(key,bus.SERVER_ID,JSON.stringify({at:Date.now(),users:roster})).expire(key,ROSTER_TTL_SEC).exec()
    : redis.hdel(key,bus.SERVER_ID);
  pending.catch(()=>{});
};

// Groups bursts of joins and leaves into one write
const scheduleRoster=(room)=>{
  if(!bus.enabled || room.rosterTimer || room.destroyed) return;
  room.rosterTimer=setTimeout(()=>{
    room.rosterTimer=null;
    if(!room.destroyed) publishRoster(room);
  },100);
};

const clearRoster=(room)=>{
  clearTimeout(room.rosterTimer);
  room.rosterTimer=null;
  const redis=bus.client();
  if(redis) redis.hdel(`presence:${room.id}`,bus.SERVER_ID).catch(()=>{});
};

// Frees a room's memory and leaves its Redis channel. Save first
const destroyRoom=(room)=>{
      room.destroyed=true;
      clearRoster(room);
      clearTimeout(room.timer);
      bus.unsubscribe(room.id);
      rooms.delete(room.id);
      room.awareness.destroy();
      room.doc.destroy();
};

// Disconnects every socket on this server and drops the room (the note was deleted)
const closeLocal =(room)=>{
  room.conns.forEach((_, ws)=>{
    ws.role=null;
    ws.close(4004, "note deleted");
  });
  destroyRoom(room);
};

// Applies a note's current sharing to sockets that are already open
const applyAccess =(room,note)=>{
  room.conns.forEach((_, ws)=>{
    const role =getRole(note,ws.userId);
    if(!role){
      ws.role=null;
      ws.close(4003,"access revoked");
    } else {
      ws.role=role;
    }
  });
  scheduleRoster(room);
};

// Another server changed sharing: reload it from MongoDB and apply it here
const refreshAccess=async (room) => {
  const note = await Note.findById(room.id).select("owner collaborators").lean();
  if(room.destroyed) return;
  if(!note) return closeLocal(room);
  applyAccess(room,{...note,collaborators:note.collaborators || []});
};

// Tells other servers what we have. wantReply=1 asks them to send theirs back
const publishSync=(room,wantReply)=>{
  const enc=encoding.createEncoder();
  encoding.writeVarUint(enc,wantReply);
  encoding.writeVarUint8Array(enc,Y.encodeStateVector(room.doc));
  bus.publish(room.id,T_SYNC,encoding.toUint8Array(enc));
};

// Shares presence states with other servers
const publishAwareness=(room,ids)=>{
  if(!ids.length) return;
  bus.publish(room.id,T_AWARENESS,awarenessProtocol.encodeAwarenessUpdate(room.awareness,ids));
};

// Handles messages that arrive from other servers
const handleBusMessage=(room,type,payload)=>{
  if(room.destroyed) return;
  try{
    switch(type){
      case T_UPDATE:
        Y.applyUpdate(room.doc,payload,REDIS_ORIGIN);
        break;
      case T_AWARENESS:
        awarenessProtocol.applyAwarenessUpdate(room.awareness,payload,REDIS_ORIGIN);
        break;
      case T_SYNC:{
        const dec = decoding.createDecoder(payload);
        const wantReply = decoding.readVarUint(dec);
        const theirVector = decoding.readVarUint8Array(dec);
        const diff = Y.encodeStateAsUpdate(room.doc, theirVector);
        if(!isEmptyUpdate(diff)) bus.publish(room.id, T_UPDATE, diff);
        publishAwareness(room, Array.from(room.awareness.getStates().keys()));
        if(wantReply) publishSync(room, 0);
        break;
      }
      case T_ACCESS:
        refreshAccess(room).catch((e)=>console.error("[ws] access refresh failed:",e.message));
        break;
      case T_CLOSED:
        closeLocal(room);
        break;
    }
  } catch (err) {
    console.error("[ws] bad bus message:",err.message);
  }
};

// Called when a note is deleted: disconnects its sockets on every server
const closeRoom=(id)=>{
  bus.publish(id,T_CLOSED,EMPTY);
  const room=rooms.get(id);
  if(room) closeLocal(room);
};

// Saves every open room (used on shutdown)
const flushAllRooms=async()=>{
      await Promise.all([...rooms.values()].map((room)=>flush(room)));
};

// Called after sharing changes: applies it to sockets on every server
const updateAccess=(noteId,note)=>{
  bus.publish(noteId,T_ACCESS,EMPTY);
  const room = rooms.get(noteId);
  if(room) applyAccess(room,note);
};

// Tell a client its write was rejected (at most once per second per connection)
const deny=(ws,reason) => {
  const now=Date.now();
  if(ws.lastDenied && now - ws.lastDenied<1000) return;
  ws.lastDenied=now;

  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc,MSG_AUTH);
  authProtocol.writePermissionDenied(enc,reason);
  send(ws, encoding.toUint8Array(enc));
};

const isEmptyUpdate = (u) => u.length === 2 && u[0] === 0 && u[1] === 0;

// Handles Yjs sync messages. Anyone may read; only editors and owners may write
const handleSync=(room,ws,decoder)=>{
    const enc=encoding.createEncoder();
    encoding.writeVarUint(enc,MSG_SYNC);

    const syncType=decoding.readVarUint(decoder);

    if(syncType===syncProtocol.messageYjsSyncStep1){
        syncProtocol.readSyncStep1(decoder,enc,room.doc);   
    }
    else if(
        syncType===syncProtocol.messageYjsSyncStep2 ||
        syncType===syncProtocol.messageYjsUpdate
    ){
        
        const update=decoding.readVarUint8Array(decoder);
        if(isEmptyUpdate(update)) return;  

        if(ws.role==="viewer"){
            if(!ws.warned){
                ws.warned=true;
                console.warn(`[ws] dropping write from viewer ${ws.userId} on ${room.id}`);
            }
            deny(ws,"read-only");
            return;
        }
        if(room.locked){
            deny(ws,"document too large");
            return;
        }
        Y.applyUpdate(room.doc,update,ws);   
    }
    else{
        throw new Error("Unknown sync message type "+syncType);
    }
    if(encoding.length(enc)>1) send(ws,encoding.toUint8Array(enc));
};

// Token bucket: each message costs one token, and tokens refill over time
const takeToken = (ws)=>{
  const now = Date.now();
  ws.tokens = Math.min(MSG_BURST, ws.tokens + ((now - ws.bucketAt) / 1000) * MSG_PER_SEC);
  ws.bucketAt = now;
  if(ws.tokens<1) return false;
  ws.tokens -= 1;
  return true;
};

// Routes a browser message to document sync or presence
const handleMessage=(room,ws,data)=>{
   if(!ws.role) return;

    if(!takeToken(ws)){
      console.warn(`[ws] message rate limit:closing ${ws.userId} on ${room.id}`);
      ws.role = null; 
      return ws.close(4029,"rate limit");
    }

    try{
        if(!ws.role) return;    
        const decoder=decoding.createDecoder(new Uint8Array(data));
        const type=decoding.readVarUint(decoder);

        if(type===MSG_SYNC){
            handleSync(room,ws,decoder);
        }
        else if(type===MSG_AWARENESS){
            const cleaned = sanitizeAwareness(room,ws,decoding.readVarUint8Array(decoder));
            if (cleaned) 
                {
                    awarenessProtocol.applyAwarenessUpdate(room.awareness,cleaned,ws);
                }
        }
    }
    catch(err){
        console.error("[ws] bad message : ",err.message);
    }
};

// Cleans up after a socket leaves. The last one out saves and unloads the room
const handleClose=async(room,ws)=>{
    if(room.destroyed) return; 

    const ids=room.conns.get(ws);
    room.conns.delete(ws);
    scheduleRoster(room);
    if(ids){
        awarenessProtocol.removeAwarenessStates(room.awareness,Array.from(ids),null);
    }
    console.log(`[ws] leave ${room.id} (${room.conns.size} clients)`);
    
    //last person left: save now, then free the memory
    if (room.conns.size === 0) {
    await flush(room);
    if (room.conns.size === 0 && !room.destroyed) {
      destroyRoom(room);
      console.log(`[ws] room ${room.id} saved and unloaded`);
    }
  }
};

// Registers a new socket in its room and starts the sync
const setupConnection=(ws,room)=>{
    ws.binaryType="arraybuffer";
    room.conns.set(ws,new Set());
    scheduleRoster(room);
    console.log(`[ws] join ${room.id} as ${ws.role} (${room.conns.size} clients)`);
    
    ws.tokens = MSG_BURST;
    ws.bucketAt = Date.now();

    ws.isAlive=true;
    ws.on("pong", ()=>(ws.isAlive=true));
    ws.on("message", (data)=>handleMessage(room,ws,data));
    ws.on("close",()=> 
        handleClose(room, ws).catch((e)=>
        console.error("[ws] close error",e.message)
        )
    );
    ws.on("error",(err)=>console.error("[ws] error:",err.message));

    //start the sync
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc,MSG_SYNC);
    syncProtocol.writeSyncStep1(enc,room.doc);
    send(ws, encoding.toUint8Array(enc));

    //send the newcomer everyone current presence
    const states = room.awareness.getStates();
    if (states.size > 0) {
    const aenc = encoding.createEncoder();
    encoding.writeVarUint(aenc,MSG_AWARENESS);
    encoding.writeVarUint8Array(
      aenc,
      awarenessProtocol.encodeAwarenessUpdate(room.awareness,Array.from(states.keys()))
    );
    send(ws, encoding.toUint8Array(aenc));
  }
};

// Handles the WebSocket upgrade: checks origin, login and access before joining the room
const attachWebSocketServer=(httpServer) => {
    const wss = new WebSocketServer({
      noServer:true,
      maxPayload:MAX_MESSAGE_BYTES
    });

        httpServer.on("upgrade",async(req,socket,head)=>{
        socket.on("error",(err)=>console.error("[ws] socket error:",err.message));

        try {
        const {pathname} = new URL(req.url,"http://localhost");
        const roomId = pathname.slice(1);

        if(!isOriginAllowed(req)) return reject(socket, 403,"Forbidden");
        
        const ipHit = await hit(`rl:ws-ip:${clientIpOf(req)}`,60);
        if(ipHit.count>WS_IP_PER_MIN) return reject(socket,429,"Too Many Requests",ipHit.ttl);

        const user = getUserFromRequest(req);
        if(!user) return reject(socket,401,"Unauthorized");
        
        const userHit = await hit(`rl:ws-user:${user.id}`, 60);
        if(userHit.count > WS_USER_PER_MIN) return reject(socket, 429, "Too Many Requests", userHit.ttl);

        if(!OBJECT_ID.test(roomId)) return reject(socket,400,"Bad Request");

        const role = await getRoleForNote(roomId,user.id);
        if(!role) return reject(socket,404,"Not Found");

        const profile = await getProfile(user.id); 
        if(!profile) return reject(socket, 401, "Unauthorized");

        const room = await getRoom(roomId);
        if(!room) return reject(socket, 404, "Not Found");

        // Count this user's open tabs on this note
        const mine = [...room.conns.keys()].filter((c)=>c.userId===user.id);
        let open = mine.length;
        if (open>=MAX_CONNS_PER_USER_PER_ROOM) {
            // Sockets that missed a heartbeat are dead (lost Wi-Fi, closed laptop): free their slots
            mine.forEach((c)=>{
                if (c.isAlive===false) {
                    c.terminate();
                    open--;
                }
            });
        }
        if(open>=MAX_CONNS_PER_USER_PER_ROOM) return reject(socket,429,"Too Many Requests");

        wss.handleUpgrade(req,socket,head,(ws)=>{
            if(room.destroyed) return ws.close(1013,"try again");
            ws.userId = user.id;
            ws.role = role;
            ws.tokenExp = user.exp;
            ws.userName = profile.name;       
            ws.color = colorFor(user.id);     
            setupConnection(ws, room);
        });
        }
        catch(err) {
        console.error("[ws] upgrade failed:",err.message);
        reject(socket, 500,"Internal Server Error");
        }
    });

  const heartbeat = setInterval(()=>{
    const now = Math.floor(Date.now()/1000);

    wss.clients.forEach((ws)=>{
    if(ws.tokenExp && ws.tokenExp<=now) {
        ws.role = null;
        return ws.close(4001, "token expired");
    }

    if(!ws.isAlive) return ws.terminate();
        ws.isAlive = false;
        ws.ping();
    });
  },HEARTBEAT_MS);

let resync=null;
let rosterRefresh=null;

if(bus.enabled){
  resync=setInterval(()=>rooms.forEach((room)=>publishSync(room,1)),RESYNC_MS);
  resync.unref();

  rosterRefresh=setInterval(()=>rooms.forEach((room)=>{ if(room.conns.size) publishRoster(room); }),ROSTER_REFRESH_MS);
  rosterRefresh.unref();
}

wss.on("close",()=>{
  clearInterval(heartbeat);
  if(resync) clearInterval(resync);
  if(rosterRefresh) clearInterval(rosterRefresh);
});

return wss;
};

// Who is online in a note, across all servers. Works on any server, even one with no sockets for the note
const getPresence=async(noteId)=>{
  const byUser=new Map();
  const add=(u)=>{
    const entry=byUser.get(u.id) || {id:u.id,name:u.name,color:u.color,role:u.role,connections:0};
    entry.connections+=u.connections;
    byUser.set(u.id,entry);
  };

  // This server: always accurate, roles are live
  const room=rooms.get(noteId);
  if(room) localRoster(room).forEach(add);

// The other servers: their lists live in Redis
const redis=bus.client();
if(redis){
  try{
    const all=await redis.hgetall(`presence:${noteId}`);
    const now=Date.now();
    Object.entries(all).forEach(([serverId,json])=>{
      if(serverId===bus.SERVER_ID) return;

      let entry;
      try{
        entry=JSON.parse(json);
      }
      catch(err){
        return;   
      }
      if(!entry || !Array.isArray(entry.users)) return;
      if(now-entry.at>ROSTER_STALE_MS) return;   
      entry.users.forEach(add);
    });
  }
  catch(err){
    const now=Date.now();
    if(now-lastPresenceWarn>10000){
      lastPresenceWarn=now;
      console.warn("[presence] Redis unavailable, showing only this server's users:", err.message || err.code || err);
    }
  }
}
return [...byUser.values()];
};

// Live numbers for the load test (reached through /internal/stats)
const getStats =()=>{
  const mem = process.memoryUsage();
  let connections = 0;
  rooms.forEach((room)=>{
    connections += room.conns.size;
  });

  // The histogram includes the 10 ms timer interval itself, so subtract it to get the actual lag
  const lag = (ns)=>Math.max(0, Math.round((ns / 1e6 - LOOP_RESOLUTION_MS)*10)/10);
  const mb = (bytes)=>Math.round((bytes / 1048576) * 10)/10;

  const stats={
    rooms: rooms.size,
    connections,
    heapUsedMB: mb(mem.heapUsed),
    rssMB: mb(mem.rss),
    loopLagMs: { p50: lag(loopDelay.percentile(50)), p99: lag(loopDelay.percentile(99)), max: lag(loopDelay.max) },
    uptimeSec: Math.round(process.uptime()),
  };
  loopDelay.reset();
  return stats;
};

module.exports={attachWebSocketServer,flushAllRooms,closeRoom,updateAccess,getPresence,getStats};
