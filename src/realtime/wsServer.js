const {WebSocketServer,WebSocket}=require("ws");
const Y=require("yjs");
const syncProtocol=require("y-protocols/sync");
const awarenessProtocol=require("y-protocols/awareness");
const encoding=require("lib0/encoding");
const decoding=require("lib0/decoding");
const {isOriginAllowed,getUserFromRequest,getRoleForNote,getProfile}=require("./auth");
const {getRole}=require("../utils/access");
const {sanitizeAwareness,colorFor} = require("./presence");
const authProtocol = require("y-protocols/auth");
const { loadInto, saveDoc, MAX_DOC_BYTES } = require("./persistence");

const MSG_SYNC=0;
const MSG_AWARENESS=1;

const MSG_AUTH = 2; // the standard Yjs message type for "permission denied"
const HEARTBEAT_MS = Number(process.env.WS_HEARTBEAT_MS || 15000);

// A message never needs to be bigger than a whole document, and a document is capped at MAX_DOC_BYTES
const MAX_MESSAGE_BYTES = MAX_DOC_BYTES + 64 * 1024;

const SAVE_DEBOUNCE_MS=2000;
const SAVE_MAX_WAIT_MS=10000;
const OBJECT_ID=/^[0-9a-f]{24}$/i;
const MAX_CONNS_PER_USER_PER_ROOM = 5; // browser tabs per user per note

const rooms=new Map();
const loading=new Map();

const send=(ws,message)=>{
    if(ws.readyState!==WebSocket.OPEN) return;

    ws.send(message,(err)=>{
        if(err) ws.close();
    });
};

const reject=(socket,code,text)=>{
    socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
}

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

const saveNow=(room)=>{
    clearTimeout(room.timer);
    room.timer=null;
    room.firstDirtyAt=0;
    room.dirty=false;

    room.saving=room.saving.then(async ()=>{
        try{
           await saveDoc(room.id,room.doc);
        }
        catch(err){
            if(err.code==="DOC_TOO_LARGE"){
                room.locked=true;   // stop accepting writes, and don't retry
                console.error(`[ws] ${room.id}: ${err.message}. The room is now read-only.`);
                return;
            }
            console.error(`[ws] save failed : ${room.id}:`,err.message);
            scheduleSave(room,5000);
        }
    });

    return room.saving;
};

//make sure all changes are saved to mongoDB immediately before proceeding
const flush=async(room)=>{
    if(room.dirty) saveNow(room);
    await room.saving;
};

//create a new room and loads the notes if anything is there in mongoDB
const createRoom=async(id)=>{
    const doc=new Y.Doc();
    const {found,seeded}=await loadInto(id,doc);
  
    //if note not exists then dont create a room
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
        locked: false,   // true when the document hit the size cap
        firstDirtyAt:0,
        saving:Promise.resolve(),
    };
    
    //awareness tells us who's online ,their cursor movement etc
    room.awareness=new awarenessProtocol.Awareness(doc);
    room.awareness.setLocalState(null);

    room.doc.on("update",(update,origin)=>{
        scheduleSave(room);

        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeUpdate(enc, update);
        const msg = encoding.toUint8Array(enc);
        room.conns.forEach((_, ws) => {
        if (ws !== origin) send(ws, msg);
        });
    });

  //presence changes :who is online who is using the cursor updates are provided here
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
   
    const msg = encoding.toUint8Array(enc);
    room.conns.forEach((_, ws) => send(ws, msg));
  });

  rooms.set(id, room);
  if (seeded) await saveNow(room);   //persist the converted text right away
  return room;

};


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

//completes the remove the room from server memorywhen it is no longer in use
const destroyRoom=(room)=>{
      room.destroyed=true;
      clearTimeout(room.timer);
      rooms.delete(room.id);
      room.awareness.destroy();
      room.doc.destroy();
};

//loses all WebSocket connections associated with a note and removes its room from the server
const closeRoom=(id)=>{
    const room=rooms.get(id);
    if(!room) return;
    room.conns.forEach((_,ws)=>{
        ws.role = null; 
        ws.close(4004,"note deleted")
});
    destroyRoom(room);
};

//saves all active rooms' pending changes to MongoDB before the WebSocket server shuts down
const flushAllRooms=async()=>{
      await Promise.all([...rooms.values()].map((room)=>flush(room)));
};

const updateAccess=(noteId,note)=>{
    const room=rooms.get(noteId);
    if(!room) return;

    room.conns.forEach((_,ws)=>{
         const role=getRole(note,ws.userId);
         if(!role){
            ws.role=null;
            ws.close(4003,"access revoked");
         }
         else{
            ws.role=role;
         }
    });
};

// Tell a client its write was rejected (at most once per second per connection)
const deny = (ws, reason) => {
  const now = Date.now();
  if (ws.lastDenied && now - ws.lastDenied < 1000) return;
  ws.lastDenied = now;

  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_AUTH);
  authProtocol.writePermissionDenied(enc, reason);
  send(ws, encoding.toUint8Array(enc));
};

// A Yjs update with no changes is exactly two zero bytes
const isEmptyUpdate = (u) => u.length === 2 && u[0] === 0 && u[1] === 0;


//called after a note's sharing changes, to apply it to sockets that are already open
const handleSync=(room,ws,decoder)=>{
    const enc=encoding.createEncoder();
    encoding.writeVarUint(enc,MSG_SYNC);

    const syncType=decoding.readVarUint(decoder);

    if(syncType===syncProtocol.messageYjsSyncStep1){
        syncProtocol.readSyncStep1(decoder,enc,room.doc);   // "tell me what I'm missing": a read, so every role may do it
    }
    else if(
        syncType===syncProtocol.messageYjsSyncStep2 ||
        syncType===syncProtocol.messageYjsUpdate
    ){
        // Both of these WRITE to the document
        const update=decoding.readVarUint8Array(decoder);
        if(isEmptyUpdate(update)) return;   // nothing to write, so nothing to refuse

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
        Y.applyUpdate(room.doc,update,ws);   // ws becomes the update's origin
    }
    else{
        throw new Error("Unknown sync message type "+syncType);
    }
    if(encoding.length(enc)>1) send(ws,encoding.toUint8Array(enc));
};

const handleMessage=(room,ws,data)=>{
    try{
        if(!ws.role) return;    
        const decoder=decoding.createDecoder(new Uint8Array(data));
        const type=decoding.readVarUint(decoder);

        if(type===MSG_SYNC){
            handleSync(room,ws,decoder);
        }
        else if(type===MSG_AWARENESS){
            // presence is allowed for every role, but it is cleaned first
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

const handleClose=async(room,ws)=>{
    if(room.destroyed) return; 

    const ids=room.conns.get(ws);
    room.conns.delete(ws);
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

const setupConnection=(ws,room)=>{
    ws.binaryType="arraybuffer";
    room.conns.set(ws, new Set());
    console.log(`[ws] join ${room.id} (${room.conns.size} clients)`);
    
    ws.isAlive=true;
    ws.on("pong", () => (ws.isAlive = true));
    ws.on("message", (data) => handleMessage(room, ws, data));
    ws.on("close", () => 
        handleClose(room, ws).catch((e)=>
        console.error("[ws] close error",e.message)
        )
    );
    ws.on("error", (err) => console.error("[ws] error:", err.message));

    //start the sync
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeSyncStep1(enc, room.doc);
    send(ws, encoding.toUint8Array(enc));

    //send the newcomer everyone current presence
    const states = room.awareness.getStates();
    if (states.size > 0) {
    const aenc = encoding.createEncoder();
    encoding.writeVarUint(aenc, MSG_AWARENESS);
    encoding.writeVarUint8Array(
      aenc,
      awarenessProtocol.encodeAwarenessUpdate(room.awareness, Array.from(states.keys()))
    );
    send(ws, encoding.toUint8Array(aenc));
  }
};

const attachWebSocketServer = (httpServer) => {
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

        httpServer.on("upgrade", async (req, socket, head) => {
        socket.on("error", (err) => console.error("[ws] socket error:", err.message));

        try {
        const { pathname } = new URL(req.url, "http://localhost");
        const roomId = pathname.slice(1);

        if (!isOriginAllowed(req)) return reject(socket, 403, "Forbidden");

        const user = getUserFromRequest(req);
        if (!user) return reject(socket, 401, "Unauthorized");

        if (!OBJECT_ID.test(roomId)) return reject(socket, 400, "Bad Request");

        const role = await getRoleForNote(roomId, user.id);
        if (!role) return reject(socket, 404, "Not Found");

        const profile = await getProfile(user.id); // NEW (Phase 4)
        if (!profile) return reject(socket, 401, "Unauthorized");

        const room = await getRoom(roomId);
        if (!room) return reject(socket, 404, "Not Found");

        // Count this user's open tabs on this note
        const mine = [...room.conns.keys()].filter((c) => c.userId === user.id);
        let open = mine.length;
        if (open >= MAX_CONNS_PER_USER_PER_ROOM) {
            // Sockets that missed a heartbeat are dead (lost Wi-Fi, closed laptop): free their slots
            mine.forEach((c) => {
                if (c.isAlive === false) {
                    c.terminate();
                    open--;
                }
            });
        }
        if (open >= MAX_CONNS_PER_USER_PER_ROOM) return reject(socket, 429, "Too Many Requests");

        wss.handleUpgrade(req, socket, head, (ws) => {
            if (room.destroyed) return ws.close(1013, "try again");
            ws.userId = user.id;
            ws.role = role;
            ws.tokenExp = user.exp;
            ws.userName = profile.name;       // NEW (Phase 4)
            ws.color = colorFor(user.id);     // NEW (Phase 4)
            setupConnection(ws, room);
        });
        }
         catch (err) {
        console.error("[ws] upgrade failed:", err.message);
        reject(socket, 500, "Internal Server Error");
        }
    });

  const heartbeat = setInterval(() => {
    const now = Math.floor(Date.now() / 1000);

    wss.clients.forEach((ws) => {
    if (ws.tokenExp && ws.tokenExp <= now) {
        ws.role = null;
        return ws.close(4001, "token expired");
    }

    if (!ws.isAlive) return ws.terminate();
        ws.isAlive = false;
        ws.ping();
    });
  }, HEARTBEAT_MS);
  wss.on("close", () => clearInterval(heartbeat));

  return wss;
};

// Who is online in a note: one entry per USER, even if they have several tabs open
const getPresence = (noteId) => {
  const room = rooms.get(noteId);
  if (!room) return [];

  const byUser = new Map();
  room.conns.forEach((_, ws) => {
    const entry = byUser.get(ws.userId) || {
      id: ws.userId,
      name: ws.userName,
      color: ws.color,
      role: ws.role,
      connections: 0,
    };
    entry.connections += 1;
    byUser.set(ws.userId, entry);
  });
  return [...byUser.values()];
};

module.exports={attachWebSocketServer,flushAllRooms,closeRoom,updateAccess,getPresence};
