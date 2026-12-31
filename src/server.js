require("dotenv").config();
const http=require("http");
const app=require("./app");
const connectDB=require("./config/database");
const {attachWebSocketServer,flushAllRooms}=require("./realtime/wsServer");
const {checkEnv}=require("./config/env");

checkEnv();

const PORT=process.env.PORT||5000;
const server=http.createServer(app);
const wss=attachWebSocketServer(server);

connectDB()
.then(()=>{
    console.log("Database connection establised successfully");
    server.listen(PORT,()=>console.log(`server is running in ${PORT}`));
})
.catch((err)=>{
    console.error("unable to connect to database",err.message);
    process.exit(1);
});

//save every open notes before process exits
let shuttingDown=false;

const shutdown=async(signal)=>{
    if(shuttingDown) return;
    shuttingDown=true;
    console.log(`${signal} received, closing connections and saving open notes...`);

    setTimeout(()=>process.exit(1),10000).unref();  

    server.close();                                 
    wss.clients.forEach((ws)=>ws.close(1001,"server restarting"));  

    try{
        await flushAllRooms();
    }
    catch(err){
        console.error("flush failed",err.message);
    }

    await new Promise((resolve)=>setTimeout(resolve,300));  
    process.exit(0);
};

process.on("SIGINT",()=>shutdown("SIGINT"));
process.on("SIGTERM",()=>shutdown("SIGTERM"));


