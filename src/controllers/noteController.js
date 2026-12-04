const Note=require("../models/notes");
const mongoose=require("mongoose");

const createNotes=async(req,res)=>{
    try{

     const {title,content,tags}=req.body;
     if(!title){
        return res.status(400).json({
            message:"title is Required"
        });
     }

     const note=await Note.create({
        title,
        content,
        tags,
        user:req.user.id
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

        const filter={ user:req.user.id};

        if(tags){
            filter.tags=tags;
        }
        if(search){
            const escaped=search.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");

            filter.$or=[
                {title:{$regex:escaped, $options:"i"}},
                {content:{$regex:escaped, $options:"i"}},
            ];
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

const getNotesById=async (req,res)=>{
    try{

        if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({
            message: "Invalid note ID"
        });
    }

      const note=await Note.findOne({
        _id:req.params.id,
        user:req.user.id,
      });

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

const updateNotes=async(req,res)=>{
    try{
         if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({
            message: "Invalid note ID"
         });
      }

       const {title,content,tags,isPinned}=req.body;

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
        _id:req.params.id,
        user:req.user.id,
       },

       {
        ...(title!==undefined && {title}),
        ...(content!==undefined && {content}),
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
        _id:req.params.id,
        user:req.user.id
     });
     if(!note){
        return res.status(404).json({
            message:"Note not Found"
        });
     }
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

module.exports={createNotes,getNotes,getNotesById,updateNotes,deleteNote};