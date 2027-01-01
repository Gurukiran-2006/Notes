const Note=require("../models/notes");
const mongoose=require("mongoose");
const User = require("../models/user");
const {closeRoom,updateAccess,getPresence}=require("../realtime/wsServer");

const getNotePresence = async (req, res)=>{
  res.json({ 
    online: await getPresence(String(req.note._id)) 
});
};

const createNotes=async(req,res)=>{
    try{

     const {title,content,tags,isPinned}=req.body;
     if(!title){
        return res.status(400).json({
            message:"title is Required"
        });
     }

     const note=await Note.create({
        owner:req.user.id,
        title,
        content,
        tags,
        isPinned,
     });

     res.status(201).json({note});
    }
    catch(err){
        console.error(err);
        res.status(500).json({
            message:"Internal Server Error"
        });
    }
}

const getNotes=async(req,res)=>{
    try{
        const search=typeof req.query.search==="string"?req.query.search.trim():"";
        const tags=typeof req.query.tags==="string"?req.query.tags:"";
        const {page=1,limit=10}=req.query;

        const pageNumber=Math.max(1,parseInt(page) || 1);
        const limitNumber=Math.min(50,Math.max(1,parseInt(limit) || 10));
        const skip=(pageNumber-1)*limitNumber;

        const filter={ 
            $and:[
                {$or :[{owner:req.user.id},{"collaborators.user":req.user.id}]},
            ],
            };

        if(tags){
            filter.$and.push({tags});
        }

        if(search){
            const escaped=search.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");

            filter.$and.push({
                $or:[
                {title:{$regex:escaped, $options:"i"}},
                {content:{$regex:escaped, $options:"i"}},
                ],
            });
        }

       const notes=await Note.find(filter).sort({
        isPinned:-1,
        createdAt:-1
       })
       .skip(skip).limit(limitNumber);

       const totalNotes=await Note.countDocuments(filter);

       res.json({
        notes,
        currentPage:pageNumber,
        totalPages:Math.ceil(totalNotes/limitNumber),
        totalNotes
    });

    }
    catch(err){
        console.error(err);
        res.status(500).json({
            message:"Internal Server Error"
        });
    }
}

const getNotesById =(req, res) => {
    try{
      res.json({ note: req.note, role: req.role });
    }

    catch(err){
        console.error(err);
        res.status(500).json({
            message:"Internal Server Error"
        });
    }
}

const updateNotes=async(req,res)=>{
    try{
         if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({
            message: "Invalid note ID"
         });
      }

       const {title,tags,isPinned}=req.body;

       if (Object.keys(req.body).length === 0) {
          return res.status(400).json({
          message: "At least one field is required"
        });
     }

       if(title!==undefined && !title.trim()){
        return res.status(400).json({
            message:"title cannot be empty"
        });
       }
       const note=await Note.findOneAndUpdate(
        {
        _id:req.note.id,
       },

       {
        ...(title!==undefined && {title}),
        ...(tags!==undefined && {tags}),
        ...(isPinned!==undefined && {isPinned})
       },

       { 
        returnDocument:"after",
        runValidators:true
       }
    );

    if(!note){
        return res.status(404).json({
            message:"Note not Found"
        });
    }

    res.json({note});
    }
    catch(err){
        console.error(err);
        res.status(500).json({
            message:"Internal Server Error"
        });
    }
}

const deleteNote=async(req,res)=>{
    try{
        if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({
            message: "Invalid note ID"
        });
    }

     const note=await Note.findOneAndDelete({
        _id:req.note.id,
     });
     
     if(!note){
        return res.status(404).json({
            message:"Note not Found"
        });
     }
     closeRoom(String(req.note._id));
     res.json({
        message:"Note deleted successfully"
     });

    }
    catch(err){
        console.error(err);
        res.status(500).json({
            message:"Internal Server Error"
        });
    }
}

const shareNote=async (req,res)=>{
    try{
    const {email,role}=req.body;

    const target=await User.findOne({email:email.toLowerCase()});

    if(!target){
        return res.status(404).json({message:"User not exists"});
    }
   
    if(String(target._id)===String(req.note.owner)){
        return res.status(400).json({message:"owner already has full access"});
    }

    const existing=req.note.collaborators.find(
        (c)=>String(c.user)===String(target._id)
    );

    if(existing){
        existing.role=role;
    }
    else{
        req.note.collaborators.push({user:target._id,role});
    }

    await req.note.save();
    updateAccess(String(req.note._id), req.note);  
    res.json({message:"Note Shared",collaborators:req.note.collaborators});
}
    catch(err){
    console.error(err);
    res.status(500).json({
         message:"Internal Server Error"
     });
    }
};

const unshareNote=async(req,res)=>{
    try{
      req.note.collaborators=req.note.collaborators.filter(
        (c)=>String(c.user)!==req.params.userId
      );

      await req.note.save();
      updateAccess(String(req.note._id), req.note);
      res.json({message:"Access removed",collaborators:req.note.collaborators});
    }
    catch(err){
    console.error(err);
    res.status(500).json({
        message:"Internal Server Error"
    });
    }
};

module.exports={createNotes,getNotes,getNotesById,updateNotes,deleteNote,shareNote,unshareNote,getNotePresence};