# One-shot Windows monitor capture. Never receives model-generated commands.
param([switch]$ListOnly)
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing,System.Windows.Forms -TypeDefinition @'
using System;
using System.IO;
using System.Drawing;
using System.Drawing.Imaging;
using System.Windows.Forms;
using System.Runtime.InteropServices;
using System.Threading;
public static class FishScreen {
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr desktop, int idx, System.Text.StringBuilder name, int size, out int needed);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
  static bool Unlocked() {
    IntPtr d = OpenInputDesktop(0,false,1);
    if(d==IntPtr.Zero)return false;
    try {
      int n;
      var name=new System.Text.StringBuilder(128);
      return GetUserObjectInformation(d,2,name,256,out n) && String.Equals(name.ToString(),"Default",StringComparison.OrdinalIgnoreCase);
    } finally {CloseDesktop(d);}
  }
  public static void Run(bool listOnly) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    if(!Unlocked())return;
    var displays=Screen.AllScreens;
    foreach(var s in displays){
      Rectangle b=s.Bounds;
      Console.WriteLine("display "+s.DeviceName+" "+b.Width+" "+b.Height+" "+(s.Primary?"primary":"other"));
    }
    if(listOnly)return;
    Console.WriteLine("ready");
    // Only check lock state on this timer. No pixels are read here.
    using(var watch=new System.Threading.Timer(_=>{if(!Unlocked())Environment.Exit(6);},null,500,500)){
      string id;
      while((id=Console.ReadLine())!=null){
        var s=Array.Find(displays,x=>x.DeviceName==id);
        if(s==null || !Unlocked())return;
        Rectangle b=s.Bounds;
        if(!Array.Exists(Screen.AllScreens,x=>x.DeviceName==id && x.Bounds==b))return;
        if((long)b.Width*b.Height>40000000)return;
        using(var image=new Bitmap(b.Width,b.Height,PixelFormat.Format24bppRgb))
        using(var stream=new MemoryStream()){
          using(var g=Graphics.FromImage(image))g.CopyFromScreen(b.Location,Point.Empty,b.Size,CopyPixelOperation.SourceCopy);
          if(!Unlocked())return;
          image.Save(stream,ImageFormat.Jpeg);
          if(stream.Length>16777216)return;
          Console.WriteLine("frame "+Convert.ToBase64String(stream.GetBuffer(),0,(int)stream.Length));
        }
      }
    }
  }
}
'@
[FishScreen]::Run($ListOnly.IsPresent)
