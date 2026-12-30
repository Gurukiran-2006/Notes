const bus=require("../realtime/redisBus");
const ENABLED=process.env.RATE_LIMIT_ENABLED!=="false";

//increasing the counter
const HIT_SCRIPT=`
local c=redis.call("INCR",KEYS[1]);
local ttl=redis.call("TTL",KEYS[1]);

if c==1 or ttl<0 then
    redis.call("EXPIRE",KEYS[1],ARGV[1]);
    ttl=tonumber(ARGV[1]);
end

return {c,ttl}
`;

//decreasing the counter
const REFUND_SCRIPT=`
local c=tonumber(redis.call("GET",KEYS[1]))
if c and c>0 then 
    return redis.call("DECR",KEYS[1]) 
end

return 0
`;

const memory=new Map();

const memHit = (key,windowSec) => {
  const now = Date.now();
  let entry = memory.get(key);
  if (!entry || entry.expiresAt<=now) {
    entry = {
        count:0,
        expiresAt:now+windowSec*1000
    };
    memory.set(key,entry);
  }
  entry.count+=1;
  return {
    count:entry.count,
    ttl: Math.ceil((entry.expiresAt-now)/1000) 
  };
};

const memRefund=(key)=>{
  const entry = memory.get(key);
  if(entry && entry.count>0) entry.count-=1;
};

setInterval(()=>{
    const now=Date.now();

    memory.forEach((entry,key)=>{
        if(entry.expiresAt<=now) memory.delete(key);
    })
},60000).unref();


const hit = async (key,windowSec)=>{
    if(!ENABLED) return {count:0,ttl:0};

    const redis = bus.client();

    if(redis){
        try{
            const [count,ttl] =
                await redis.eval(HIT_SCRIPT,1,key,windowSec);

            return{
                count:Number(count),
                ttl:Number(ttl)
            };
        } 
        catch(err){
            console.error("[RateLimiter] Redis HIT failed:",err.message);
        }
    }

    return memHit(key,windowSec);
};

const refund = async (key)=>{
  if(!ENABLED) return;

  const redis = bus.client();
  if(redis){
    try{
      await redis.eval(REFUND_SCRIPT,1,key);
      return;
    } 
    catch(err){
        console.error("[RateLimiter] Redis Refund failed:",err.message);
    }
  }
   memRefund(key);
};

const limiter = ({name,windowSec,max,key,refundOnSuccess=false})=>async (req,res,next)=>{
  if(!ENABLED) return next();

  let k;
  try {
    k = `rl:${name}:${key(req)}`;
    const {count,ttl} = await hit(k,windowSec);

    if(count>max){
      const retryAfter = Math.max(ttl,1);
      res.set("Retry-After",String(retryAfter));
      return res.status(429).json({
        message: "Too many requests. Please try again later.",
        retryAfterSeconds: retryAfter,
      });
    }
  }
    catch(err){
    return next(); 
  }

  if (refundOnSuccess) {
    res.on("finish",()=>{
      if(res.statusCode<400 || res.statusCode>=500) 
          refund(k).catch(()=>{}
        );
    });
  }
  next();
};

const emailOf = (req)=>
  String((req.body && req.body.email) || "").trim().toLowerCase().slice(0,100);

const loginLimiters = [
  limiter({
    name: "login-account",
    windowSec: 900,
    max: Number(process.env.LOGIN_MAX_FAILURES || 5),
    key: (req) => `${req.ip}:${emailOf(req)}`,
    refundOnSuccess: true,
  }),
  limiter({
    name: "login-ip",
    windowSec: 900,
    max: Number(process.env.LOGIN_IP_MAX_FAILURES || 50),
    key: (req) => req.ip,
    refundOnSuccess: true,
  }),
];

const signupLimiter = limiter({
  name: "signup",
  windowSec: 3600,
  max: Number(process.env.SIGNUP_PER_HOUR || 20),
  key: (req) => req.ip,
});

const apiLimiter = limiter({
  name: "api",
  windowSec: 60,
  max: Number(process.env.API_PER_MIN || 1200),
  key: (req) => req.ip,
});

const clientIpOf = (req) => {
  if (process.env.TRUST_PROXY === "true") {
    const forwarded = req.headers["x-forwarded-for"];
    if (forwarded) return String(forwarded).split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
};

module.exports = {hit,refund,limiter,clientIpOf,loginLimiters,signupLimiter,apiLimiter };



