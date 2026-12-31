const isProd=process.env.NODE_ENV==="production";

//stops the server at startup with a clear message instead of failing later
const checkEnv=()=>{
    const problems=[];

    ["JWT_SECRET","MONGO_URI"].forEach((name)=>{
        if(!process.env[name]) problems.push(`${name} is missing`);
    });

    if(isProd){
        if(process.env.JWT_SECRET && process.env.JWT_SECRET.length<32){
            problems.push("JWT_SECRET must be at least 32 characters in production");
        }
        if(!process.env.CLIENT_ORIGINS){
            problems.push("CLIENT_ORIGINS is missing (browsers would be refused on the WebSocket)");
        }
        if(!process.env.REDIS_URL){
            console.warn("[env] REDIS_URL is not set: running as a single server, with no cross-server sync");
        }
    }

    if(problems.length){
        console.error("Configuration problems:\n - "+problems.join("\n - "));
        process.exit(1);
    }
};

module.exports={checkEnv};