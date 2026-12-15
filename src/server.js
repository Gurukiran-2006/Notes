require("dotenv").config();
const http=require("http");
const app=require("./app");
const  connectDB=require("./config/database");
const {attachWebSocketServer, flushAllRooms}=require("./realtime/wsServer");

const PORT=process.env.PORT||5000;
const server=http.createServer(app);
attachWebSocketServer(server);

connectDB()
.then(()=>{
    console.log("Database connection establised successfully");
    server.listen(PORT,()=>console.log(`server is running in ${PORT}`));
})
.catch((err)=> console.log("unable to connect to database",err.message));

//save every open notes before process exits

const shutdown=async(signal)=>{
    console.log(`${signal} received,saving open notes`);
    try{
       await flushAllRooms();
    }
    catch(err){
        console.error("flush failed",err.message);
    }
    process.exit(0);
};

process.on("SIGINT",()=>shutdown("SIGINT"));
process.on("SIGTERM",()=>shutdown("SIGTERM"));


