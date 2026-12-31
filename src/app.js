const helmet=require("helmet");
const express=require("express");
const cors=require("cors");
const cookieParser=require("cookie-parser");
const crypto=require("crypto");
const {getStats}=require("./realtime/wsServer");
const {apiLimiter}=require("./utils/rateLimit");
const mongoose=require("mongoose");
const bus=require("./realtime/redisBus");


const authRouter=require("./routes/authRoutes");
const notesRouter=require("./routes/notesRouter");

const app=express();

if (process.env.TRUST_PROXY === "true") app.set("trust proxy", 1);

app.use(helmet());

const allowedOrigins=(process.env.CLIENT_ORIGINS || "").split(",").map((s)=>s.trim()).filter(Boolean);
app.use(cors({
    origin:allowedOrigins.length ? allowedOrigins : true,
    credentials: true 
})
);

app.use(express.json());
app.use(cookieParser());

app.get("/health", (req, res) => {
    res.json({
        status: "OK",
        message: "Notes API is running"
    });
});

app.get("/internal/stats", (req, res) => {
  const key = process.env.METRICS_KEY || "";
  const given = String(req.get("x-metrics-key") || "");
  const ok = key && given.length === key.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key));
  if(!ok) return res.status(404).json({ message: "Not found" });
  res.json(getStats());
});

app.get("/ready", (req, res) => {
  const db = mongoose.connection.readyState === 1;
  const redis = !bus.enabled ? "off" : bus.isReady() ? "up" : "down";
  
  res.status(db ? 200 : 503).json({ status: db ? "ready" : "not ready", mongo: db ? "up" : "down", redis });
});

app.use(apiLimiter);

app.use("/auth",authRouter);
app.use("/notes",notesRouter);

app.use((req,res)=>{
res.status(404).json({
    message:"Route not found"
});
});

//global error handlers
app.use((err,req,res,next)=>{
    if(err.name==="CastError"){
        return res.status(400).json({message:"Invalid id"});
    }
    console.error(err);
    res.status(err.status||500).json({
        message:err.status?err.message:"Something went wrong",
    });
});

module.exports=app;


