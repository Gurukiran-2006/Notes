require("dotenv").config();
const http=require("http");
const app=require("./app");
const  connectDB=require("./config/database");
const {attachWebSocketServer}=require("./realtime/wsServer");

const PORT=process.env.PORT||5000;
const server=http.createServer(app);
attachWebSocketServer(server);

connectDB()
.then(()=>{
    console.log("Database connection establised successfully");
    server.listen(PORT,()=>console.log(`server is running in ${PORT}`));
})
.catch((err)=> console.log("unable to connect to database",err.message));


