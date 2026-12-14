const mongoose=require("mongoose");

const collaboratorSchema=new mongoose.Schema({
    user:{
        type:mongoose.Schema.Types.ObjectId,
        ref:"User",
        required:true
    },
    role:{
        type:mongoose.Schema.Types.ObjectId,
        enum:["editor","viewer"],
        required:true
    },
},
    {_id:false}
);

const noteSchema=new mongoose.Schema({
    owner:{
        type:mongoose.Schema.Types.ObjectId,
        ref:"User",
        required:true
    },
    title:{
        type:String,
        required:true,
        trim:true
    },
    content:{
        type:String,
        default:""
    },
    tags:{
        type:[String],
        default:[]
    },
    isPinned:{
        type:Boolean,
        default:false
    },
    collaborators:{
        type:[collaboratorSchema],
        default:[]
    },
    ydocState:{
        type:Buffer,
        select:false
    },
},
    {
        timestamps:true
}
);

noteSchema.index({
    owner: 1,
    isPinned: -1,
    createdAt: -1
});

noteSchema.index({"collaborators.user":1});


module.exports=mongoose.model("Note",noteSchema);