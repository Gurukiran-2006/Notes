const Y=require("yjs");
const Note=require("../models/notes");

const TEXT_KEY="content";


// MongoDB can hand back a Buffer or a BSON Binary; normalize both to a Uint8Array
const toBytes = (value) => {
  if (!value) return null;
  if (typeof value.length === "function") {
    // BSON Binary: .length() is the number of valid bytes
    return new Uint8Array(value.buffer.subarray(0, value.length()));
  }
  return new Uint8Array(value); // Buffer or Uint8Array
};


const loadInto=async(noteId,doc)=>{
    const note=await Note.findById(noteId).select("+ydocState");
    if(!note){
        return {found:false};
    }
    
    const state = toBytes(note.ydocState);
    if (state && state.length>0){
        Y.applyUpdate(doc, state);
        return { found: true, seeded: false };
    }

    if(note.content){
        doc.getText(TEXT_KEY).insert(0,note.content);
        return {found:true,seeded:true};
    }

    return {found:true,seeded:false};
};

const MAX_DOC_BYTES = Number(process.env.MAX_DOC_MB || 6)*1024*1024

const saveDoc = async (noteId, doc) => {
  const state = Buffer.from(Y.encodeStateAsUpdate(doc));

  if (state.length > MAX_DOC_BYTES) {
    const err = new Error(`document is ${state.length} bytes, over the ${MAX_DOC_BYTES} byte limit`);
    err.code = "DOC_TOO_LARGE";
    throw err;
  }

  const content = doc.getText(TEXT_KEY).toString();
  await Note.updateOne({ _id: noteId }, { $set: { ydocState: state, content } });
};

module.exports = {loadInto,saveDoc,MAX_DOC_BYTES};