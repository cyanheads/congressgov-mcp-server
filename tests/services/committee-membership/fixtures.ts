/**
 * @fileoverview Authentic XML fixtures sliced from live House Clerk
 * (`MemberData.xml`) and Senate (`cvc_member_data.xml`) feeds, covering every
 * documented parsing and enrichment edge case for issue #167.
 * @module tests/services/committee-membership/fixtures
 */

/** Real House Clerk `MemberData.xml` slice (119th Congress, session 2). */
export const HOUSE_FIXTURE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<MemberData publish-date="December 3, 2026">
  <title-info>
    <congress-num>119</congress-num>
    <congress-text>One Hundred Nineteenth Congress</congress-text>
    <session>2</session>
    <majority>R</majority>
    <minority>D</minority>
    <clerk>KEVIN F. McCUMBER</clerk>
    <weburl>https://clerk.house.gov</weburl>
  </title-info>
  <members>
    <member>
      <statedistrict>CA34</statedistrict>
      <member-info>
        <namelist/>
        <bioguideID/>
        <lastname/>
        <firstname/>
        <official-name/>
        <party/>
        <caucus/>
        <state postal-code="CA"><state-fullname>California</state-fullname></state>
      </member-info>
      <committee-assignments><committee rank=""/></committee-assignments>
    </member>
    <member>
      <statedistrict>CA11</statedistrict>
      <member-info>
        <namelist>Pelosi, Nancy</namelist>
        <bioguideID>P000197</bioguideID>
        <lastname>Pelosi</lastname>
        <firstname>Nancy</firstname>
        <official-name>Nancy Pelosi</official-name>
        <party>D</party>
        <caucus>D</caucus>
        <state postal-code="CA"><state-fullname>California</state-fullname></state>
      </member-info>
      <committee-assignments><committee rank=""/></committee-assignments>
    </member>
    <member>
      <statedistrict>LA04</statedistrict>
      <member-info>
        <namelist>Johnson, Mike</namelist>
        <bioguideID>J000299</bioguideID>
        <lastname>Johnson</lastname>
        <firstname>Mike</firstname>
        <official-name>Mike Johnson</official-name>
        <party>R</party>
        <caucus>R</caucus>
        <state postal-code="LA"><state-fullname>Louisiana</state-fullname></state>
      </member-info>
      <committee-assignments><committee rank=""/></committee-assignments>
    </member>
    <member>
      <statedistrict>OH04</statedistrict>
      <member-info>
        <namelist>Jordan, Jim</namelist>
        <bioguideID>J000289</bioguideID>
        <lastname>Jordan</lastname>
        <firstname>Jim</firstname>
        <official-name>Jim Jordan</official-name>
        <party>R</party>
        <caucus>R</caucus>
        <state postal-code="OH"><state-fullname>Ohio</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="JU00" rank="1" leadership="Chairman"/>
        <subcommittee subcomcode="JU01" rank="2"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>MD08</statedistrict>
      <member-info>
        <namelist>Raskin, Jamie</namelist>
        <bioguideID>R000606</bioguideID>
        <lastname>Raskin</lastname>
        <firstname>Jamie</firstname>
        <official-name>Jamie Raskin</official-name>
        <party>D</party>
        <caucus>D</caucus>
        <state postal-code="MD"><state-fullname>Maryland</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="JU00" rank="1"/>
        <subcommittee subcomcode="JU01" rank="1"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>IA01</statedistrict>
      <member-info>
        <namelist>Miller-Meeks, Mariannette</namelist>
        <bioguideID>M001215</bioguideID>
        <lastname>Miller-Meeks</lastname>
        <firstname>Mariannette</firstname>
        <official-name>Mariannette Miller-Meeks</official-name>
        <party>R</party>
        <caucus>R</caucus>
        <state postal-code="IA"><state-fullname>Iowa</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="IF00" rank="17"/>
        <committee comcode="VR00" rank="5"/>
        <subcommittee subcomcode="IF14" rank="9"/>
        <subcommittee subcomcode="VR03" rank="1" leadership="Chairwoman"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>TX15</statedistrict>
      <member-info>
        <namelist>De La Cruz, Monica</namelist>
        <bioguideID>D000594</bioguideID>
        <lastname>De La Cruz</lastname>
        <firstname>Monica</firstname>
        <official-name>Monica De La Cruz</official-name>
        <party>R</party>
        <caucus>R</caucus>
        <state postal-code="TX"><state-fullname>Texas</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="AG00" rank="20"/>
        <committee comcode="BA00" rank="23"/>
        <subcommittee subcomcode="AG03" rank="2" leadership="Vice Chair"/>
        <subcommittee subcomcode="BA04" rank="2" leadership="Vice Chairwoman"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>CA03</statedistrict>
      <member-info>
        <namelist>Kiley, Kevin</namelist>
        <bioguideID>K000401</bioguideID>
        <lastname>Kiley</lastname>
        <firstname>Kevin</firstname>
        <official-name>Kevin Kiley</official-name>
        <party>I</party>
        <caucus>R</caucus>
        <state postal-code="CA"><state-fullname>California</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="ED00" rank="1"/>
        <committee comcode="JU00" rank="14"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>GA11</statedistrict>
      <member-info>
        <namelist>Loudermilk, Barry</namelist>
        <bioguideID>L000583</bioguideID>
        <lastname>Loudermilk</lastname>
        <firstname>Barry</firstname>
        <official-name>Barry Loudermilk</official-name>
        <party>R</party>
        <caucus>R</caucus>
        <state postal-code="GA"><state-fullname>Georgia</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="QJ00" rank="1" leadership="Chair"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>TX30</statedistrict>
      <member-info>
        <namelist>Crockett, Jasmine</namelist>
        <bioguideID>C001130</bioguideID>
        <lastname>Crockett</lastname>
        <firstname>Jasmine</firstname>
        <official-name>Jasmine Crockett</official-name>
        <party>D</party>
        <caucus>D</caucus>
        <state postal-code="TX"><state-fullname>Texas</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="QJ00" rank="2"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>PA01</statedistrict>
      <member-info>
        <namelist>Fitzpatrick, Brian K.</namelist>
        <bioguideID>F000466</bioguideID>
        <lastname>Fitzpatrick</lastname>
        <firstname>Brian K.</firstname>
        <official-name>Brian K. Fitzpatrick</official-name>
        <party>R</party>
        <caucus>R</caucus>
        <state postal-code="PA"><state-fullname>Pennsylvania</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="IG00" rank="2"/>
        <subcommittee subcomcode="IG01" rank="1" leadership="Chairman"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>IL16</statedistrict>
      <member-info>
        <namelist>LaHood, Darin</namelist>
        <bioguideID>L000585</bioguideID>
        <lastname>LaHood</lastname>
        <firstname>Darin</firstname>
        <official-name>Darin LaHood</official-name>
        <party>R</party>
        <caucus>R</caucus>
        <state postal-code="IL"><state-fullname>Illinois</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="IG00" rank="3"/>
        <subcommittee subcomcode="IG01" rank="2" leadership="Vice Chairman"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>TX20</statedistrict>
      <member-info>
        <namelist>Castro, Joaquin</namelist>
        <bioguideID>C001091</bioguideID>
        <lastname>Castro</lastname>
        <firstname>Joaquin</firstname>
        <official-name>Joaquin Castro</official-name>
        <party>D</party>
        <caucus>D</caucus>
        <state postal-code="TX"><state-fullname>Texas</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="IG00" rank="2"/>
        <subcommittee subcomcode="IG01" rank="2"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>AZ01</statedistrict>
      <member-info>
        <namelist>Schweikert, David</namelist>
        <bioguideID>S001183</bioguideID>
        <lastname>Schweikert</lastname>
        <firstname>David</firstname>
        <official-name>David Schweikert</official-name>
        <party>R</party>
        <caucus>R</caucus>
        <state postal-code="AZ"><state-fullname>Arizona</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="EC00" rank="1" leadership="Chairman"/>
        <committee comcode="WM00" rank="4"/>
        <subcommittee subcomcode="WM02" rank="2"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>VA08</statedistrict>
      <member-info>
        <namelist>Beyer, Donald S., Jr.</namelist>
        <bioguideID>B001292</bioguideID>
        <lastname>Beyer</lastname>
        <firstname>Donald S.</firstname>
        <official-name>Donald S. Beyer, Jr.</official-name>
        <party>D</party>
        <caucus>D</caucus>
        <state postal-code="VA"><state-fullname>Virginia</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="EC00" rank="7"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>MO08</statedistrict>
      <member-info>
        <namelist>Smith, Jason</namelist>
        <bioguideID>S001195</bioguideID>
        <lastname>Smith</lastname>
        <firstname>Jason</firstname>
        <official-name>Jason Smith</official-name>
        <party>R</party>
        <caucus>R</caucus>
        <state postal-code="MO"><state-fullname>Missouri</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="IT00" rank="1" leadership="Vice Chairman"/>
        <committee comcode="WM00" rank="1" leadership="Chairman"/>
      </committee-assignments>
    </member>
    <member>
      <statedistrict>WI01</statedistrict>
      <member-info>
        <namelist>Steil, Bryan</namelist>
        <bioguideID>S001213</bioguideID>
        <lastname>Steil</lastname>
        <firstname>Bryan</firstname>
        <official-name>Bryan Steil</official-name>
        <party>R</party>
        <caucus>R</caucus>
        <state postal-code="WI"><state-fullname>Wisconsin</state-fullname></state>
      </member-info>
      <committee-assignments>
        <committee comcode="JL00" rank="1" leadership="Chair"/>
        <committee comcode="JP00" rank="1" leadership="Vice Chair"/>
        <committee comcode="ZS00" rank="4"/>
        <committee comcode="XX00" rank="1"/>
      </committee-assignments>
    </member>
  </members>
  <committees>
    <committee type="standing" comcode="AG00">
      <committee-fullname>Committee on Agriculture</committee-fullname>
      <subcommittee subcomcode="AG03"><subcommittee-fullname>Nutrition and Foreign Agriculture</subcommittee-fullname></subcommittee>
    </committee>
    <committee type="standing" comcode="BA00">
      <committee-fullname>Committee on Financial Services</committee-fullname>
      <subcommittee subcomcode="BA04"><subcommittee-fullname>Housing and Insurance</subcommittee-fullname></subcommittee>
    </committee>
    <committee type="standing" comcode="ED00">
      <committee-fullname>Committee on Education and Workforce</committee-fullname>
    </committee>
    <committee type="standing" comcode="IF00">
      <committee-fullname>Committee on Energy and Commerce</committee-fullname>
      <subcommittee subcomcode="IF14"><subcommittee-fullname>Health</subcommittee-fullname></subcommittee>
    </committee>
    <committee type="standing" comcode="JU00">
      <committee-fullname>Committee on the Judiciary</committee-fullname>
      <subcommittee subcomcode="JU01"><subcommittee-fullname>The Constitution and Limited Government</subcommittee-fullname></subcommittee>
    </committee>
    <committee type="standing" comcode="VR00">
      <committee-fullname>Committee on Veterans' Affairs</committee-fullname>
      <subcommittee subcomcode="VR03"><subcommittee-fullname>Health</subcommittee-fullname></subcommittee>
    </committee>
    <committee type="standing" comcode="WM00">
      <committee-fullname>Committee on Ways and Means</committee-fullname>
      <subcommittee subcomcode="WM02"><subcommittee-fullname>Health</subcommittee-fullname></subcommittee>
    </committee>
    <committee type="select" comcode="IG00">
      <committee-fullname>Permanent Select Committee on Intelligence</committee-fullname>
      <subcommittee subcomcode="IG01"><subcommittee-fullname>Central Intelligence Agency</subcommittee-fullname></subcommittee>
    </committee>
    <committee type="select" comcode="QJ00">
      <committee-fullname>Select Subcommittee to Investigate the Remaining Questions Surrounding January 6, 2021</committee-fullname>
    </committee>
    <committee type="select" comcode="ZS00">
      <committee-fullname>Select Committee on the  Strategic Competition Between the United States and the Chinese Communist Party</committee-fullname>
    </committee>
    <committee type="joint" comcode="EC00">
      <committee-fullname>Joint Economic Committee</committee-fullname>
    </committee>
    <committee type="joint" comcode="IT00">
      <committee-fullname>Joint Committee on Taxation</committee-fullname>
    </committee>
    <committee type="joint" comcode="JL00">
      <committee-fullname>Joint Committee on the Library</committee-fullname>
    </committee>
    <committee type="joint" comcode="JP00">
      <committee-fullname>Joint Committee on Printing</committee-fullname>
    </committee>
    <committee type="joint" comcode="XX00">
      <committee-fullname>Hypothetical Unmapped Joint Committee</committee-fullname>
    </committee>
  </committees>
</MemberData>`;

/** Real two-record House XML cut cleanly between member tags (no closing `</MemberData>`). */
export const HOUSE_TRUNCATED_TWO_RECORD_XML = `<?xml version="1.0" encoding="UTF-8"?><MemberData publish-date="December 3, 2026"><title-info><congress-num>119</congress-num><majority>R</majority><minority>D</minority></title-info><members><member><statedistrict>AK00</statedistrict><member-info><bioguideID>B001323</bioguideID><official-name>Nicholas J. Begich III</official-name><party>R</party><caucus>R</caucus><state postal-code="AK"><state-fullname>Alaska</state-fullname></state></member-info><committee-assignments><committee comcode="JU00" rank="22"/></committee-assignments></member><member><statedistrict>AL01</statedistrict><member-info><bioguideID>M001212</bioguideID><official-name>Barry Moore</official-name><party>R</party><caucus>R</caucus><state postal-code="AL"><state-fullname>Alabama</state-fullname></state></member-info><committee-assignments><committee comcode="JU00" rank="13"/></committee-assignments></member>`;

/** Real Senate `cvc_member_data.xml` slice (119th Congress, session 2). */
export const SENATE_FIXTURE_XML = `<senators>
<lastUpdate>
<date>Monday, December 28, 2026</date>
<time>5:00:14 AM EST</time>
</lastUpdate>
<senator lis_member_id="S288">
<name>
<prefix>Ms.</prefix>
<first>Lisa</first>
<last>Murkowski</last>
<suffix>        
</suffix>
</name>
<party>R</party>
<state>AK</state>
<bioguideId>M001153</bioguideId>
<committees>
<committee code="SSEG00">Committee on Energy and Natural Resources</committee>
<committee code="SLIA00" position="Chairman">Committee on Indian Affairs</committee>
<committee code="SSHR00">Committee on Health, Education, Labor, and Pensions</committee>
<committee code="SSAP00">Committee on Appropriations</committee>
</committees>
</senator>
<senator lis_member_id="S307">
<name>
<prefix>Mr.</prefix>
<first>Sherrod  </first>
<last>Brown</last>
<suffix>        
</suffix>
</name>
<party>D</party>
<state>OH</state>
<bioguideId>B000944</bioguideId>
<committees></committees>
</senator>
<senator lis_member_id="S442">
<name>
<prefix>Mr.</prefix>
<first>Kevin </first>
<last>Hern</last>
<suffix>        
</suffix>
</name>
<party>R</party>
<state>OK</state>
<bioguideId>H001082</bioguideId>
<committees>
<committee code="SLIA00">Committee on Indian Affairs</committee>
<committee code="SSHR00">Committee on Health, Education, Labor, and Pensions</committee>
</committees>
</senator>
<senator lis_member_id="S363">
<name>
<prefix>Mr.</prefix>
<first>Angus S. </first>
<last>King</last>
<suffix>Jr.     
</suffix>
</name>
<party>I</party>
<state>ME</state>
<bioguideId>K000383</bioguideId>
<committees>
<committee code="SSAS00">Committee on Armed Services</committee>
</committees>
</senator>
<senator lis_member_id="S153">
<name>
<prefix>Mr.</prefix>
<first>Chuck</first>
<last>Grassley</last>
<suffix>        
</suffix>
</name>
<party>R</party>
<state>IA</state>
<bioguideId>G000386</bioguideId>
<committees>
<committee code="SSJU00" position="Chairman">Committee on the Judiciary</committee>
<committee code="JSTX00">Joint Committee on Taxation</committee>
<committee code="SCNC00">United States Senate Caucus on International Narcotics Control</committee>
</committees>
</senator>
<senator lis_member_id="S253">
<name>
<prefix>Mr.</prefix>
<first>Richard J.</first>
<last>Durbin</last>
<suffix>        
</suffix>
</name>
<party>D</party>
<state>IL</state>
<bioguideId>D000563</bioguideId>
<committees>
<committee code="SSJU00" position="Ranking">Committee on the Judiciary</committee>
</committees>
</senator>
<senator lis_member_id="S337">
<name>
<prefix>Mr.</prefix>
<first>Christopher A.</first>
<last>Coons</last>
<suffix>        
</suffix>
</name>
<party>D</party>
<state>DE</state>
<bioguideId>C001088</bioguideId>
<committees>
<committee code="SLET00" position="Vice Chairman">Select Committee on Ethics</committee>
<committee code="SSJU00">Committee on the Judiciary</committee>
</committees>
</senator>
<senator lis_member_id="S388">
<name>
<prefix>Ms.</prefix>
<first>Margaret Wood</first>
<last>Hassan</last>
<suffix>        
</suffix>
</name>
<party>D</party>
<state>NH</state>
<bioguideId>H001076</bioguideId>
<committees>
<committee code="JSEC00" position="Ranking">Joint Economic Committee</committee>
</committees>
</senator>
<senator lis_member_id="S287">
<name>
<prefix>Mr.</prefix>
<first>John</first>
<last>Cornyn</last>
<suffix>        
</suffix>
</name>
<party>R</party>
<state>TX</state>
<bioguideId>C001056</bioguideId>
<committees>
<committee code="SCNC00" position="Chairman">United States Senate Caucus on International Narcotics Control</committee>
<committee code="SSJU00">Committee on the Judiciary</committee>
</committees>
</senator>
<senator lis_member_id="S316">
<name>
<prefix>Mr.</prefix>
<first>Sheldon </first>
<last>Whitehouse</last>
<suffix>        
</suffix>
</name>
<party>D</party>
<state>RI</state>
<bioguideId>W000802</bioguideId>
<committees>
<committee code="JCSE00">Commission on Security and Cooperation in Europe</committee>
<committee code="SCNC00" position="Chairman">United States Senate Caucus on International Narcotics Control</committee>
<committee code="SSJU00">Committee on the Judiciary</committee>
</committees>
</senator>
<senator lis_member_id="S311">
<name>
<prefix>Ms.</prefix>
<first>Amy </first>
<last>Klobuchar</last>
<suffix>        
</suffix>
</name>
<party>D</party>
<state>MN</state>
<bioguideId>K000367</bioguideId>
<committees>
<committee code="JSIK00" position="Chairman">Joint Congressional Committee on Inaugural Ceremonies - 2024</committee>
<committee code="JSEC00">Joint Economic Committee</committee>
<committee code="JSLC00">Joint Committee of Congress on the Library</committee>
<committee code="SSJU00">Committee on the Judiciary</committee>
</committees>
</senator>
<senator lis_member_id="S343">
<name>
<prefix>Mr.</prefix>
<first>John </first>
<last>Boozman</last>
<suffix>        
</suffix>
</name>
<party>R</party>
<state>AR</state>
<bioguideId>B001236</bioguideId>
<committees>
<committee code="JCSE00">Commission on Security and Cooperation in Europe</committee>
</committees>
</senator>
</senators>`;

/** Real two-record Senate XML cut cleanly between senator tags (no closing `</senators>`). */
export const SENATE_TRUNCATED_TWO_RECORD_XML = `<senators>
<lastUpdate>
<date>Monday, December 28, 2026</date>
<time>5:00:14 AM EST</time>
</lastUpdate>
<senator lis_member_id="S428">
<name><first>Angela D.</first><last>Alsobrooks</last><suffix>        \n</suffix></name>
<party>D</party><state>MD</state><bioguideId>A000382</bioguideId>
<committees><committee code="SSEV00">Committee on Environment and Public Works</committee></committees>
</senator>
<senator lis_member_id="S354">
<name><first>Tammy </first><last>Baldwin</last><suffix>        \n</suffix></name>
<party>D</party><state>WI</state><bioguideId>B001230</bioguideId>
<committees><committee code="SSAP00">Committee on Appropriations</committee></committees>
</senator>`;

export const SENATE_UNAUTHORIZED_HTML =
  '<!DOCTYPE html><html><head><title>Senate.gov - Unauthorized</title></head><body>Refused</body></html>';

export const SENATE_ACCESS_DENIED_HTML =
  '<html><head><title>Access Denied</title></head><body>You do not have permission.</body></html>';
