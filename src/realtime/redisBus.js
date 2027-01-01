const Redis=require("ioredis");
const crypto=require("crypto");
const encoding=require("lib0/encoding");
const decoding=require("lib0/decoding");

const enabled=Boolean(process.env.REDIS_URL);
const SERVER_ID=crypto.randomBytes(8).toString("hex");
const PREFIX="notes:room:";

let pub=null;
let sub=null;
let handlers=new Map();

let lastLog=0;
const logThrottled=(msg)=>{
    const now=Date.now();
    if(now-lastLog>5000){
        lastLog=now;
        console.error(msg);
    }
};

const init=()=>{
    if(!enabled|| pub) return;

    // Publishing fails fast while Redis is down instead of queueing forever
     pub=new Redis(process.env.REDIS_URL,{enableOfflineQueue:false});
     sub=new Redis(process.env.REDIS_URL);

    pub.on("error",(e)=>logThrottled(`[redis] publisher : ${e.message}`));
    sub.on("error",(e)=>logThrottled(`[redis] subscriber : ${e.message}`));
    sub.on("ready",()=>console.log("[redis] connected"));

    sub.on("messageBuffer",(channel,message)=>{
        const roomId=channel.toString().slice(PREFIX.length);
        const handler=handlers.get(roomId);

        if(!handler) return;

        try{
            const dec=decoding.createDecoder(new Uint8Array(message));
            const from=decoding.readVarString(dec);
            if(from === SERVER_ID) return; // our own message coming back
            const type=decoding.readVarUint(dec);
            const payload=decoding.readVarUint8Array(dec);
            handler(type,payload);
        }
        catch(err){
            console.error("[redis] bad message :",err.message);
        }
    });
};

const subscribe = async (roomId, handler) => {
  handlers.set(roomId,handler);
  if(sub) await sub.subscribe(PREFIX + roomId);
};

const unsubscribe=(roomId)=>{
    handlers.delete(roomId);
    if(sub) sub.unsubscribe(PREFIX+roomId).catch(()=>{});
};

const publish = (roomId, type, payload) => {
  if(!pub) return;
  const enc = encoding.createEncoder();
  encoding.writeVarString(enc,SERVER_ID);
  encoding.writeVarUint(enc,type);
  encoding.writeVarUint8Array(enc,payload);
  pub.publish(PREFIX + roomId, Buffer.from(encoding.toUint8Array(enc))).catch((e) =>
    logThrottled(`[redis] publish failed: ${e.message}`)
  );
};

// The publisher connection, reused by the rate limiter (null when Redis is off)
const client=()=>pub;

// True when this server's Redis connections are up
const isReady=()=>
  pub!==null && sub!==null && pub.status==="ready" && sub.status==="ready";

module.exports={enabled,init,subscribe,unsubscribe,publish,client,isReady,SERVER_ID};