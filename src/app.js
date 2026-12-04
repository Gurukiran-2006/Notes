require("dotenv").config();

const helmet=require("helmet");

const express=require("express");
const cors=require("cors");
const connectDB=require("./config/database");

const app=express();
const cookieParser=require("cookie-parser");

const authRouter=require("./routes/authRoutes");

const notesRouter=require("./routes/notesRouter");

const rateLimit = require("express-rate-limit");

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit:process.env.NODE_ENV === "production" ? 10 : 100,
    skipSuccessfulRequests: true,
    message: {
        message: "Too many requests. Please try again later."
    }
});

app.use("/auth/login", authLimiter);
app.use("/auth/signup", authLimiter);

app.use(helmet());

app.use(cors({
    origin:"http://localhost:5173",
    credentials:true
}));
app.use(express.json());
app.use(cookieParser());

app.get("/health", (req, res) => {
    res.json({
        status: "OK",
        message: "Notes API is running"
    });
});

app.use("/auth",authRouter);

app.use("/notes",notesRouter);

connectDB()
.then(()=>{
    console.log("database connection establised successfully");
    app.listen(process.env.PORT||5000,()=>
    console.log("server is running")
);
})
.catch((err)=>
console.log("unable to connect to database "+err.message))