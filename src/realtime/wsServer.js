const {WebSocketServer,WebSocket}=require("ws");
const Y=require("yjs");
const syncProtocol=require("y-protocols/sync");
const awarenessProtocol=require("y-protocols/awareness");
const encoding=require("lib0/encoding");
const decoding=require("lib0/decoding");
const mongoose=require("mongoose");

const MSG_SYNC=0;
const MSG_AWARENESS=1;

const rooms=new Map();

const send=(ws,message)=>{
    if(ws.readyState!==WebSocket.OPEN) return;

    ws.send(message,(err)=>{
        if(err) ws.close();
    });
};


const getRoom=(id)=>{
    let room=rooms.get(id);
    if(room) return room;

    room={
        id,
        doc:new Y.Doc(),
        conns:new Map()
    };

    room.awareness=new awarenessProtocol.Awareness(room.doc);
    room.awareness.setLocalState(null);

    //document changed : changes made to everyone except the original author 
    room.doc.on("update",(update,origin)=>{
        const enc=encoding.createEncoder();
        encoding.writeVarUint(enc,MSG_SYNC);
        syncProtocol.writeUpdate(enc,update);
        const msg=encoding.toUint8Array(enc);

        room.conns.forEach((_,ws)=>{
            if(ws!==origin) send(ws,msg);
        });
    });

    //presence changes :who is online who is using the cursor updates are provided here
    room.awareness.on("update",({added,updated,removed},origin)=>{
    if(origin && room.conns.has(origin)){
    const ids=room.conns.get(origin);
    added.forEach((id)=> ids.add(id));
    removed.forEach((id)=>ids.delete(id));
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
    });

    rooms.set(id,room);
    return room;
};

const handleMessage=(room,ws,data)=>{
    try{
        const decoder=decoding.createDecoder(new Uint8Array(data));
        const type=decoding.readVarUint(decoder);

        if(type===MSG_SYNC){
            const enc=encoding.createEncoder();
            encoding.writeVarUint(enc,MSG_SYNC);
            syncProtocol.readSyncMessage(decoder,enc,room.doc,ws);

            if(encoding.length(enc)>1){
                send(ws,encoding.toUint8Array(enc));
            }
        }
        else if(type===MSG_AWARENESS){
            awarenessProtocol.applyAwarenessUpdate(
                room.awareness,
                decoding.readVarUint8Array(decoder),
                ws
            );
        }
    }
    catch(err){
        console.error("[ws] bad message : ",err.message);
    }
};

const handleClose=(room,ws)=>{
    const ids=room.conns.get(ws);
    room.conns.delete(ws);
    if(ids){
        awarenessProtocol.removeAwarenessStates(room.awareness,Array.from(ids),null);
    }
    console.log(`[ws] leave ${room.id} (${room.conns.size} clients)`);
};

const setupConnection=(ws,room)=>{
    ws.binaryType="arraybuffer";
    room.conns.set(ws, new Set());
    console.log(`[ws] join ${room.id} (${room.conns.size} clients)`);
    
    ws.isAlive=true;
    ws.on("pong", () => (ws.isAlive = true));
    ws.on("message", (data) => handleMessage(room, ws, data));
    ws.on("close", () => handleClose(room, ws));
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

const attachWebSocketServer=(httpServer)=>{
    const wss=new WebSocketServer({
        noServer:true,
        maxPayload:2*1024*1024
    });

    httpServer.on("upgrade", (req, socket, head) => {
    const { pathname } = new URL(req.url, "http://localhost");
    const roomId = pathname.slice(1);

    if (!mongoose.isValidObjectId(roomId)) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      setupConnection(ws, getRoom(roomId));
    });
  });

 // Remove dead connections (lost Wi-Fi, closed laptop lids)
  const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (!ws.isAlive) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);
  wss.on("close", () => clearInterval(heartbeat));

  return wss;
};

module.exports={attachWebSocketServer};
