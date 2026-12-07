const helmet=require("helmet");
const express=require("express");
const cors=require("cors");
const cookieParser=require("cookie-parser");
const rateLimit = require("express-rate-limit");


const authRouter=require("./routes/authRoutes");
const notesRouter=require("./routes/notesRouter");

const app=express();

if(process.env.NODE_ENV==="production"){
    app.set("trust proxy",1);
}

app.use(helmet());

app.use(
    cors({
    origin:process.env.CLIENT_URL||"http://localhost:5173",
    credentials:true
})
);
app.use(express.json());
app.use(cookieParser());


const authLimiter=rateLimit({
    windowMs:15*60*1000,
    limit:process.env.NODE_ENV === "production"?10:100,
    skipSuccessfulRequests:true,
    message:{
        message:"Too many requests. Please try again later."
    }
});

app.use("/auth/login", authLimiter);
app.use("/auth/signup", authLimiter);


app.get("/health", (req, res) => {
    res.json({
        status: "OK",
        message: "Notes API is running"
    });
});

app.use("/auth",authRouter);
app.use("/notes",notesRouter);

app.use((req,res)=>{
res.status(400).json({
    message:"Route not found"
});
});

//global error handlers

app.use((err,req,res,next)=>{
    if(err.name==="CastError"){
        return res.status(400).json({message:"Invalid id"});
    }
    console.err(err);
    res.status(err.status||500).json({
        message:err.status?err.message:"Something went wrong",
    });
});

module.exports=app;


