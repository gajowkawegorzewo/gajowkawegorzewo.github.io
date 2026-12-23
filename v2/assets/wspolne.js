// Gajówka v2: menu na telefonie i dolny pasek, wspólne dla wszystkich podstron.
(function(){
  var NAWIGUJ='https://www.google.com/maps/dir/?api=1&destination='+encodeURIComponent('Gajówka, Kamień 1')+'&destination_place_id=ChIJ3ed-ZeUt4kYRFw31BAA1afA&travelmode=driving';
  var b=document.querySelector('.navtoggle'),m=document.getElementById('navlinks');
  function ustaw(o){m.classList.toggle('open',o);b.setAttribute('aria-expanded',o?'true':'false');b.setAttribute('aria-label',o?'Zamknij menu':'Otwórz menu');document.body.style.overflow=o?'hidden':'';}
  if(b&&m){
    ustaw(false);
    b.addEventListener('click',function(){ustaw(!m.classList.contains('open'));});
    m.addEventListener('click',function(e){if(e.target.closest('a'))ustaw(false);});
    document.addEventListener('keydown',function(e){if(e.key==='Escape'&&m.classList.contains('open')){ustaw(false);b.focus();}});
  }
  var p=document.createElement('div');p.className='pasek';
  p.innerHTML='<a href="tel:+48574753831">Zadzwoń</a><a href="'+NAWIGUJ+'" target="_blank" rel="noopener">Nawiguj</a><a href="/v2/rezerwacja.html">Wolne terminy</a>';
  document.body.appendChild(p);
  // zabezpieczenie: po chwili wszystko jest widoczne, nawet gdy przeglądarka zgubi zdarzenie przewijania
  window.addEventListener('load',function(){setTimeout(function(){document.querySelectorAll('.reveal').forEach(function(x){x.classList.add('in');});},1500);});
})();
